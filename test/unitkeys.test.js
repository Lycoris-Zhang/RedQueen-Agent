import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GreatRouterClient } from '../src/greatrouter.js';
import { UnitKeySync, hintTail, beijingClock, buildUsageReport, englishName, unitKeyName, nextSlotMs } from '../src/unitkeys.js';

const grConfig = { baseUrl: 'https://gr.example.test', email: 'owner@example.test', stateFile: '', checkMs: 0, loginCooldownMs: 60_000, codeTimeoutMs: 1000, codeIntervalMs: 10 };
const mail = { configured: true, mail: { host: 'imap.example.test' }, async waitForCode() { return { code: '111111' }; } };

/** 假平台：key 存在内存里，能列、建、设上限、删 */
function fakePlatform(initial) {
  const keys = initial.map((k) => ({ ...k }));
  const calls = [];
  let n = 0;
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body });
  const fetch = async (url, init = {}) => {
    const p = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path: p, body });
    if (p === '/api/auth/send-email-code') return reply(200, { success: true });
    if (p === '/api/auth/email-login') return reply(200, { success: true, data: { access_token: 'tok-'.padEnd(40, 'x') } });
    if (p === '/api/api-keys/list') return reply(200, { success: true, data: { api_keys: keys } });
    if (p === '/api/api-keys/create') {
      n += 1;
      keys.unshift({ id: `new${n}`, name: body.key_name, key_prefix: 'sk-gr-new', api_key: `sk-gr-new-SECRETBODY-n00${n}`, max_cost_dollars: null, total_cost_dollars: 0, status: 'active' });
      return reply(200, { success: true });
    }
    const m = p.match(/^\/api\/api-keys\/(set-limit|delete)\/(.+)$/);
    if (m) {
      const k = keys.find((x) => x.id === m[2]);
      if (!k) return reply(404, { success: false, message: 'no such key' });
      if (m[1] === 'set-limit') k.max_cost_dollars = body.max_cost_dollars;
      else keys.splice(keys.indexOf(k), 1);
      return reply(200, { success: true });
    }
    return reply(404, { success: false });
  };
  return { fetch, keys, calls };
}

const key = (id, name, tail, limit, spent) => ({ id, name, key_prefix: 'sk-gr-x', api_key: `sk-gr-x-SECRETBODY-${tail}`, max_cost_dollars: limit, total_cost_dollars: spent, status: 'active' });

function fakeClain(rows, ops = []) {
  const done = [];
  return {
    enabled: true, rows, ops, done,
    async call(name, args) {
      assert.equal(name, 'read_view');
      if (args.view === 'unit_key_op') return JSON.stringify({ rows: this.ops.filter((o) => o.status === 'open'), count: this.ops.length });
      assert.equal(args.view, 'unit_api_key');
      return JSON.stringify({ rows: this.rows, count: this.rows.length });
    },
    async callAction(name, args) { assert.equal(name, 'finish_unit_key_op'); this.done.push(args); },
  };
}

/** 能登记 key 的假中台：记下收到的研究单元和 key；fail 用来模拟中台没上线这个工具或没有权限 */
function fakeClainWrite(rows, { owner = { name: '虚构负责人', union_id: 'on_owner', open_id: 'ou_owner' }, fail = null, ops = [] } = {}) {
  const saved = [];
  const done = [];
  return {
    enabled: true, rows, saved, ops, done,
    async call(name, args) {
      assert.equal(name, 'read_view');
      if (args.view === 'unit_key_op') return JSON.stringify({ rows: this.ops.filter((o) => o.status === 'open'), count: this.ops.length });
      assert.equal(args.view, 'unit_api_key');
      return JSON.stringify({ rows: this.rows, count: this.rows.length });
    },
    async setUnitKey(project, key) { if (fail) throw new Error(fail); this.saved.push({ project, key }); return { ok: true, hint: `sk-…${key.slice(-4)}`, owner }; },
    async callAction(name, args) { assert.equal(name, 'finish_unit_key_op'); this.done.push(args); },
  };
}

const unit = (over) => ({ project_id: 'u1', project_code: 'P-01-01', project_name: '示例研究单元', api_quota: '457.36', api_unit: '美元', has_key: true, key_hint: 'sk-…f00d', rotate_since: null, rotate_who: null, ...over });

async function setup(keys, rows, opts = {}) {
  const p = fakePlatform(keys);
  const gr = new GreatRouterClient({ gr: grConfig, mail, fetch: p.fetch });
  await gr.login();
  const notes = [];
  const sync = new UnitKeySync({ gr, clain: fakeClain(rows), notify: (t) => notes.push(t), ...opts });
  return { p, gr, sync, notes };
}

test('掩码取尾号', () => {
  assert.equal(hintTail('sk-…f00d'), 'f00d');
  assert.equal(hintTail('sk-...AbCdEf'), 'CdEf');
  assert.equal(hintTail(''), '');
});

test('研究单元又换了额度：按尾号认出它的 key，上限调到累计换得，私聊告诉主人', async () => {
  const { p, sync, notes } = await setup([key('k1', 'someone', 'f00d', 450.45, 200), key('k2', 'old', 'aaaa', 100, 10)], [unit()]);
  const r = await sync.run();
  assert.equal(p.keys.find((k) => k.id === 'k1').max_cost_dollars, 457.36);
  assert.equal(p.keys.find((k) => k.id === 'k2').max_cost_dollars, 100, '个人 key 不动');
  assert.match(r.actions[0], /P-01-01.*上限 \$450\.45 → \$457\.36/);
  assert.match(notes[0], /已自动调整/);
  assert.equal(sync.ownerOf('k1'), '研究单元 P-01-01');
  assert.equal(sync.ownerOf('k2'), '');

  // 再对一次：对得上，不再调
  const before = p.calls.length;
  const again = await sync.run();
  assert.deepEqual(again.actions, []);
  assert.ok(!p.calls.slice(before).some((c) => c.path.includes('set-limit')));
});

test('新研究单元还没有 key：建一个、设上限、完整 key 只私聊发一次；中台存好后自动对上', async () => {
  const rows = [unit({ project_id: 'u2', project_code: 'P-02-01', api_quota: '120', has_key: false, key_hint: null })];
  const { p, sync, notes } = await setup([key('k1', 'someone', 'f00d', 50, 0)], rows);
  const r = await sync.run();
  const made = p.keys.find((k) => k.name === 'unit-P-02-01');
  assert.ok(made);
  assert.equal(made.max_cost_dollars, 120);
  assert.match(r.actions[0], /建了 key「unit-P-02-01」（尾号 n001），上限 \$120\.00/);
  const secretNotes = notes.filter((t) => t.includes('SECRETBODY'));
  assert.equal(secretNotes.length, 1);
  assert.match(secretNotes[0], /资产盘点 › 研究单元 API key/);
  assert.ok(!JSON.stringify(r).includes('SECRETBODY'), '对账结果里不留完整 key');
  assert.equal(sync.ownerOf(made.id), '研究单元 P-02-01');

  // 还没存进中台：不重复建；又换了额度，上限照样跟上
  rows[0].api_quota = '150';
  await sync.run();
  assert.equal(p.keys.filter((k) => k.name === 'unit-P-02-01').length, 1);
  assert.equal(made.max_cost_dollars, 150);

  // 主人存进中台（掩码尾号 n001）：以后按尾号认
  rows[0].has_key = true;
  rows[0].key_hint = 'sk-…n001';
  const done = await sync.run();
  assert.deepEqual(done.actions, []);
  assert.equal(sync.ownerOf(made.id), '研究单元 P-02-01');
  assert.equal(notes.filter((t) => t.includes('SECRETBODY')).length, 1);
});

test('新研究单元：建好 key 后自动存进中台，并私聊负责人（含用法和查余额）', async () => {
  const rows = [unit({ project_id: 'u2', project_code: 'P-02-01', api_quota: '120', has_key: false, key_hint: null })];
  const p = fakePlatform([key('k1', 'someone', 'f00d', 50, 0)]);
  const gr = new GreatRouterClient({ gr: grConfig, mail, fetch: p.fetch });
  await gr.login();
  const clain = fakeClainWrite(rows);
  const notes = [];
  const dmed = [];
  const sync = new UnitKeySync({ gr, clain, notify: (t) => notes.push(t), dm: (owner, text) => dmed.push({ owner, text }) });
  const r = await sync.run();
  assert.equal(clain.saved.length, 1);
  assert.equal(clain.saved[0].project, 'u2');
  assert.match(clain.saved[0].key, /SECRETBODY/);
  assert.equal(dmed.length, 1);
  assert.equal(dmed[0].owner.union_id, 'on_owner');
  assert.match(dmed[0].text, /SECRETBODY/, '整把 key 发给负责人');
  assert.match(dmed[0].text, /chat\/completions/, '含使用方法');
  assert.match(dmed[0].text, /私聊红皇后.*\/查询额度/);
  assert.doesNotMatch(dmed[0].text, /api\/v1\/balance|Authorization|balance_milli_cents/);
  assert.match(r.actions[0], /已存进中台，已私聊发给负责人/);
  assert.ok(!notes.some((t) => t.includes('SECRETBODY')), '存进中台后主人那边不再收到完整 key');
  assert.ok(!JSON.stringify(r).includes('SECRETBODY'), '对账结果里不留完整 key');
});

test('存进中台失败（或中台还没上线这个工具）：退回把完整 key 私聊给主人，让主人手工保存', async () => {
  const rows = [unit({ project_id: 'u2', project_code: 'P-02-01', api_quota: '120', has_key: false, key_hint: null })];
  const clain = fakeClainWrite(rows, { fail: '中台接口错误：没有这个工具' });
  const { sync, notes } = await setup([], rows, { clain });
  const r = await sync.run();
  assert.match(r.actions[0], /存进中台失败：中台接口错误：没有这个工具/);
  const secretNotes = notes.filter((t) => t.includes('SECRETBODY'));
  assert.equal(secretNotes.length, 1);
  assert.match(secretNotes[0], /资产盘点 › 研究单元 API key/);
});

test('存进中台成功但私聊负责人失败：告诉主人去转告，不重复发完整 key', async () => {
  const rows = [unit({ project_id: 'u2', project_code: 'P-02-01', api_quota: '120', has_key: false, key_hint: null })];
  const clain = fakeClainWrite(rows);
  const { sync, notes } = await setup([], rows, { clain, dm: async () => { throw new Error('飞书不让私聊'); } });
  const r = await sync.run();
  assert.match(r.actions[0], /已存进中台，但私聊负责人.*失败：飞书不让私聊/);
  assert.ok(!notes.some((t) => t.includes('SECRETBODY')));
});

test('中台里没有研究单元负责人：存进中台，动作行提示请主人转告', async () => {
  const rows = [unit({ project_id: 'u2', project_code: 'P-02-01', api_quota: '120', has_key: false, key_hint: null })];
  const clain = fakeClainWrite(rows, { owner: null });
  const { sync } = await setup([], rows, { clain, dm: async () => { throw new Error('不该私聊'); } });
  const r = await sync.run();
  assert.match(r.actions[0], /已存进中台，中台里没有这个研究单元的负责人/);
});

test('认不出 key 时不乱调：中台的尾号在平台上找不到或有重复，只提醒一次', async () => {
  const { p, sync, notes } = await setup([key('k1', 'a', 'beef', 10, 0), key('k2', 'b', 'beef', 20, 0)], [unit({ key_hint: 'sk-…beef' })]);
  const r = await sync.run();
  assert.deepEqual(r.actions, []);
  assert.match(r.warnings[0], /有 2 个 key 是这个尾号/);
  assert.ok(!p.calls.some((c) => c.path.includes('set-limit')));
  await sync.run();
  assert.equal(notes.filter((t) => t.includes('尾号 beef')).length, 1);
});

test('个人老 key：快用完时提醒一次，不调不删；没上限的也提醒一次；上限改了再到线才再提醒', async () => {
  const { p, sync, notes } = await setup([key('k1', 'alice', '1111', 100, 95), key('k2', 'bob', '2222', 100, 10), key('k3', 'Default Key', '3333', null, 0)], []);
  await sync.run();
  assert.equal(notes.length, 2);
  assert.ok(notes.some((t) => t.includes('alice：已花 $95.00 / 上限 $100.00') && !t.includes('bob')));
  assert.ok(notes.some((t) => /「Default Key」没有设上限/.test(t)));
  await sync.run();
  assert.equal(notes.length, 2, '同样的情况不重复提醒');
  p.keys.find((k) => k.id === 'k1').max_cost_dollars = 200; // 主人加了额度
  p.keys.find((k) => k.id === 'k1').total_cost_dollars = 190;
  await sync.run();
  assert.equal(notes.length, 3);
  assert.ok(!p.calls.some((c) => c.path.includes('set-limit') || c.path.includes('delete')));
});

test('控制台接口的 key 编号是数字：同一个快用完的提醒也只发一次', async () => {
  // 控制台 /api/api-keys/list 给的是 number 编号；按对象键/Map 比对时数字和字符串对不上，
  // 曾经导致刚设的提醒被当成「key 不在了」删掉，每 10 分钟重发一次
  const { sync, notes } = await setup([{ id: 8002, name: 'test-budget', key_prefix: 'sk-gr-x', api_key: 'sk-gr-x-' + 'SECRETBODY-' + 'f00d', max_cost_dollars: 111.83, total_cost_dollars: 111.81, status: 'active' }], []);
  await sync.run();
  assert.equal(notes.length, 1);
  await sync.run();
  await sync.run();
  assert.equal(notes.length, 1, '同一个 key 不重复提醒');
  assert.ok(!JSON.stringify(sync.last).includes('SECRETBODY'));
});

test('定时对账：GreatRouter 没登录时跳过，不在后台触发验证码登录', async () => {
  const p = fakePlatform([]);
  const gr = new GreatRouterClient({ gr: grConfig, mail, fetch: p.fetch });
  const sync = new UnitKeySync({ gr, clain: fakeClain([unit()]) });
  assert.equal(await sync.tick(), null);
  assert.equal(p.calls.length, 0);
});

test('官方接口不给完整 key（尾号认不出）：按 key 名字 unit-<编号> 认出研究单元的 key', async () => {
  // 掩码尾号 f00d，平台上这把 key 没有尾号（官方接口只给前缀），只能按名字认
  const { p, sync } = await setup([{ ...key('k1', 'unit-P-01-01', 'f00d', 450.45, 200), tail: '' }], [unit()]);
  const r = await sync.run();
  assert.equal(p.keys.find((k) => k.id === 'k1').max_cost_dollars, 457.36, '按名字认出后照常调上限');
  assert.match(r.actions[0], /上限 \$450\.45 → \$457\.36/);
  assert.ok(!r.warnings.length);
});

test('资源岗要求新建 key：对账时建好、存进中台、私聊负责人，并回填办结', async () => {
  const rows = [unit({ project_id: 'u2', project_code: 'P-02-01', api_quota: '120', has_key: false, key_hint: null })];
  const ops = [{ id: 'op1', project_id: 'u2', project_code: 'P-02-01', project_name: '示例研究单元', op: 'create', status: 'open', key_tail: null }];
  const clain = fakeClainWrite(rows, { ops });
  const dmed = [];
  const { p, sync } = await setup([key('k1', 'someone', 'f00d', 50, 0)], rows, { clain, dm: (owner, text) => dmed.push({ owner, text }) });
  const r = await sync.run();
  const made = p.keys.find((k) => k.name === 'unit-P-02-01');
  assert.ok(made, '按操作建了 key');
  assert.equal(made.max_cost_dollars, 120);
  assert.equal(clain.saved.length, 1, '存进中台');
  assert.equal(dmed.length, 1, '私聊负责人');
  assert.equal(clain.done.length, 1, '回填办结');
  assert.equal(clain.done[0].id, 'op1');
  assert.equal(clain.done[0].ok, true);
  assert.match(clain.done[0].note, /尾号 n001/);
  assert.match(r.actions[0], /按资源岗的要求建了 key/);
  assert.ok(!JSON.stringify(r).includes('SECRETBODY'), '对账结果里不留完整 key');
});

test('办结时中台说单子已经办结（存回 key 已触发自动办结）：不当失败，照常通报，日志写明私聊了谁', async () => {
  const rows = [unit({ project_id: 'u2', project_code: 'P-02-01', api_quota: '120', has_key: false, key_hint: null })];
  const ops = [{ id: 'op1', project_id: 'u2', project_code: 'P-02-01', project_name: '示例研究单元', op: 'create', status: 'open', key_tail: null }];
  const clain = fakeClainWrite(rows, { ops });
  // 中台在 set_unit_key 存回 key 时已把单子办结，再办结会报这句
  clain.callAction = async (name, args) => {
    assert.equal(name, 'finish_unit_key_op');
    clain.done.push(args);
    throw new Error('没有这项待办的 key 操作，可能已经办结');
  };
  const logs = [];
  const logger = { info: (t) => logs.push(t), warn: (t) => logs.push(`WARN ${t}`) };
  const dmed = [];
  const { sync } = await setup([key('k1', 'someone', 'f00d', 50, 0)], rows, { clain, dm: (owner, text) => dmed.push({ owner, text }), logger });
  const r = await sync.run();
  assert.equal(dmed.length, 1, '私聊负责人');
  assert.ok(!r.warnings.length, '不当成失败');
  assert.match(r.actions[0], /按资源岗的要求建了 key/);
  assert.ok(logs.some((t) => /已私聊发给负责人/.test(t)), '日志写明私聊了谁');
  assert.ok(!logs.some((t) => /办结失败|没能办成/.test(t)), '不再报执行失败');
});

test('资源岗要求新建 key，但这个单元已经有 key：不重复建，回填失败', async () => {
  const rows = [unit({ project_id: 'u1', has_key: true, key_hint: 'sk-…f00d' })];
  const ops = [{ id: 'op9', project_id: 'u1', project_code: 'P-01-01', project_name: '示例研究单元', op: 'create', status: 'open', key_tail: null }];
  const clain = fakeClainWrite(rows, { ops });
  const { p, sync } = await setup([key('k1', 'unit-P-01-01', 'f00d', 457.36, 200)], rows, { clain });
  const before = p.keys.length;
  const r = await sync.run();
  assert.equal(p.keys.length, before, '没有建第二个 key');
  assert.equal(clain.done.length, 1);
  assert.equal(clain.done[0].ok, false);
  assert.match(clain.done[0].note, /已经有 key/);
  assert.ok(r.warnings.some((t) => t.includes('没能办成')));
});

test('资源岗要求新建 key，平台上已有同名 key（中台还没存）：不重复建', async () => {
  const rows = [unit({ project_id: 'u2', project_code: 'P-02-01', api_quota: '120', has_key: false, key_hint: null })];
  const ops = [{ id: 'op10', project_id: 'u2', project_code: 'P-02-01', project_name: '示例研究单元', op: 'create', status: 'open', key_tail: null }];
  const clain = fakeClainWrite(rows, { ops });
  const { p, sync } = await setup([key('k7', 'unit-P-02-01', 'aaaa', 120, 0)], rows, { clain });
  await sync.run();
  assert.equal(p.keys.filter((k) => k.name === 'unit-P-02-01').length, 1, '没有建第二个同名 key');
  assert.equal(clain.done[0].ok, false);
  assert.match(clain.done[0].note, /平台上已经有 key/);
});

test('暂停的单元留下的 key 不当成个人的老 key 去提醒', async () => {
  const rows = [unit({ project_id: 'u1', has_key: false, key_hint: null, paused: true })];
  const { sync, notes } = await setup([key('k1', 'unit-P-01-01', 'f00d', 100, 99)], rows);
  await sync.run();
  assert.equal(notes.length, 0, '暂停的单元不提醒');
});

test('A portal delete ticket cannot disable an existing key', async () => {
  const rows = [unit({ project_id: 'u1', has_key: false, key_hint: null, paused: true })];
  const ops = [{ id: 'op2', project_id: 'u1', project_code: 'P-01-01', project_name: '示例研究单元', op: 'delete', status: 'open', key_tail: 'sk-…f00d' }];
  const clain = fakeClainWrite(rows, { ops });
  const { p, sync, notes } = await setup([key('k1', 'unit-P-01-01', 'f00d', 457.36, 200)], rows, { clain });
  const r = await sync.run();
  assert.equal(p.keys.length, 1);
  assert.equal(clain.done[0].ok, false);
  assert.match(r.warnings[0], /禁止自动删除/);
  // 下一轮：对账暂停，不重建、不调上限、不提醒
  clain.ops = [];
  const before = p.calls.length;
  const told = notes.length;
  await sync.run();
  assert.equal(p.keys.length, 1, '保留原 key');
  assert.ok(!p.calls.slice(before).some((c) => c.path.includes('create') || c.path.includes('set-limit')));
  assert.equal(notes.length, told, '暂停的单元不再提醒');
});

test('删除的 key 在平台上认不出：回填失败并提醒，不乱删别的 key', async () => {
  const rows = [unit({ project_id: 'u1', has_key: false, key_hint: null, paused: true })];
  const ops = [
    { id: 'op3', project_id: 'u1', project_code: 'P-01-01', project_name: '示例研究单元', op: 'delete', status: 'open', key_tail: 'sk-…beef' },
  ];
  const clain = fakeClainWrite(rows, { ops });
  const { p, sync, notes } = await setup([key('k1', 'a', 'beef', 10, 0), key('k2', 'b', 'beef', 20, 0)], rows, { clain });
  const r = await sync.run();
  assert.equal(p.keys.length, 2, '一个都没删');
  assert.equal(clain.done.length, 1);
  assert.equal(clain.done[0].ok, false);
  assert.match(clain.done[0].note, /禁止自动删除/);
  assert.match(r.warnings[0], /禁止自动删除/);
  assert.ok(notes.some((t) => t.includes('没能办成')));
});

test('中台还没上线 key 操作（读不到 unit_key_op）：对账照常，只留一条日志', async () => {
  const rows = [unit()];
  const clain = {
    enabled: true,
    async call(name, args) {
      if (args.view === 'unit_key_op') throw new Error('中台接口错误：没有这个视图');
      return JSON.stringify({ rows, count: rows.length });
    },
  };
  const { p, sync, notes } = await setup([key('k1', 'unit-P-01-01', 'f00d', 450.45, 200)], rows, { clain });
  const r = await sync.run();
  assert.equal(p.keys.find((k) => k.id === 'k1').max_cost_dollars, 457.36, '上限照常调');
  assert.ok(!r.warnings.length);
  assert.equal(notes.length, 1);
});

test('北京时间：日报按北京时间的日期和第几分钟判断', () => {
  // 2026-12-07 04:00 UTC = 北京时间 12:00
  assert.deepEqual(beijingClock(Date.UTC(2026, 11, 7, 4, 0)), { day: '2026-12-07', minutes: 720 });
  assert.deepEqual(beijingClock(Date.UTC(2026, 11, 6, 21, 30)), { day: '2026-12-07', minutes: 330 });
});

test('API 用量日报：研究单元的 key 按尾号认，个人的 key 单列，暂停的单元单列', () => {
  // 和 #units() 喂给日报的形状一致：id/code/name/quota/hasKey/tail/paused
  const asUnit = (over) => {
    const r = unit(over);
    return { id: r.project_id, code: r.project_code, name: r.project_name, quota: Number(r.api_quota), hasKey: r.has_key, tail: hintTail(r.key_hint), paused: Boolean(r.paused) };
  };
  const units = [
    asUnit({ project_id: 'u1', project_code: 'P-01-01', project_name: '示例单元甲', api_quota: '100', has_key: true, key_hint: 'sk-…f00d' }),
    asUnit({ project_id: 'u2', project_code: 'P-02-01', project_name: '示例单元乙', api_quota: '50', has_key: false, key_hint: null }),
    asUnit({ project_id: 'u3', project_code: 'P-03-01', project_name: '示例单元丙', api_quota: '80', has_key: false, key_hint: null, paused: true }),
  ];
  const keys = [
    { id: 'k1', name: 'unit-P-01-01', tail: 'f00d', limit: 100, spent: 12.5 },
    { id: 'k2', name: 'test-budget', tail: '1111', limit: 50, spent: 49 },
    { id: 'k3', name: 'unit-P-03-01', tail: '3333', limit: 80, spent: 0 },
  ];
  const text = buildUsageReport(units, keys, { day: '2026-12-07', balance: { balance: 1234, consumed: 5678 } });
  assert.match(text, /API 用量日报（2026-12-07）/);
  assert.match(text, /账户余额 \$1234\.00，累计消耗 \$5678\.00/);
  assert.match(text, /P-01-01「示例单元甲」：已用 \$12\.50 \/ 上限 \$100\.00（13%）/);
  assert.match(text, /P-02-01「示例单元乙」：还没有 key/);
  assert.match(text, /P-03-01「示例单元丙」：对账已暂停/);
  assert.match(text, /test-budget：已用 \$49\.00 \/ 上限 \$50\.00/);
  assert.ok(!text.includes('unit-P-01-01'), '研究单元的 key 不再重复列在个人 key 里');
  assert.ok(!text.includes('unit-P-03-01'), '暂停单元的 key 不列在个人 key 里');
  assert.ok(!text.includes('SECRETBODY'));
});

test('API 用量日报：每天 12:00 发一次，同一天不重复发，第二天再发', async () => {
  const { sync, notes } = await setup([key('k1', 'unit-P-01-01', 'f00d', 457.36, 200)], [unit()]);
  const noon = Date.UTC(2026, 11, 7, 4, 0); // 北京时间 12:00
  assert.equal(await sync.reportTick(Date.UTC(2026, 11, 7, 3, 59)), null, '还没到点不发');
  assert.ok(await sync.reportTick(noon));
  assert.equal(notes.length, 1);
  assert.match(notes[0], /API 用量日报/);
  assert.match(notes[0], /P-01-01「示例研究单元」：已用 \$200\.00 \/ 上限 \$457\.36/);
  assert.equal(await sync.reportTick(noon + 5 * 60_000), null, '同一天不重复发');
  assert.ok(await sync.reportTick(Date.UTC(2026, 11, 8, 4, 0)), '第二天照常发');
  assert.equal(notes.length, 2);
});

test('API 用量日报：过了 12:00 的宽限窗口才启动就不补发', async () => {
  const { sync, notes } = await setup([key('k1', 'unit-P-01-01', 'f00d', 457.36, 200)], [unit()]);
  assert.ok(await sync.reportTick(Date.UTC(2026, 11, 7, 4, 14)), '12:14 仍在宽限内');
  assert.equal(notes.length, 1);
  const fresh = new UnitKeySync({ gr: sync.gr, clain: fakeClain([unit()]), notify: (t) => notes.push(t) });
  assert.equal(await fresh.reportTick(Date.UTC(2026, 11, 7, 4, 16)), null, '12:16 已过宽限');
});

test('API 用量日报：读平台失败时不算发过，下一分钟重试', async () => {
  const { sync, notes } = await setup([key('k1', 'unit-P-01-01', 'f00d', 457.36, 200)], [unit()]);
  const noon = Date.UTC(2026, 11, 7, 4, 0);
  const original = sync.gr.listKeys.bind(sync.gr);
  let fail = true;
  sync.gr.listKeys = async () => {
    if (fail) { fail = false; throw new Error('连不上 GreatRouter'); }
    return original();
  };
  await assert.rejects(sync.reportTick(noon), /连不上 GreatRouter/);
  assert.equal(notes.length, 0);
  assert.ok(await sync.reportTick(noon + 60_000), '下一分钟重试成功');
  assert.equal(notes.length, 1);
});

test('key 的命名：英文名用全名（名_姓），中文名按映射表翻译，没映射就只写研究单元编号', () => {
  assert.equal(englishName('Sample User', {}), 'Sample_User');
  assert.equal(englishName('sample', {}), 'sample');
  assert.equal(englishName('示例甲', { 示例甲: 'Sample User' }), 'Sample_User');
  assert.equal(englishName('示例甲', {}), '', '没有译名时不瞎拼');
  assert.equal(englishName('', {}), '');
  assert.equal(unitKeyName('P-01-01', '示例甲', { 示例甲: 'Sample User' }), 'unit-P-01-01-Sample_User');
  assert.equal(unitKeyName('P-01-01', '示例甲', {}), 'unit-P-01-01');
  assert.equal(unitKeyName('P-01-01', 'Sample User', {}), 'unit-P-01-01-Sample_User');
});

test('给新研究单元建 key 时用 unit-<编号>-<负责人英文全名> 命名', async () => {
  const rows = [unit({ project_id: 'u2', project_code: 'P-02-01', api_quota: '120', has_key: false, key_hint: null, owner_name: '示例甲' })];
  const p = fakePlatform([]);
  const gr = new GreatRouterClient({ gr: grConfig, mail, fetch: p.fetch });
  await gr.login();
  const sync = new UnitKeySync({ gr, clain: fakeClainWrite(rows), notify: () => {}, ownerNames: { 示例甲: 'Sample User' } });
  await sync.run();
  assert.ok(p.keys.some((k) => k.name === 'unit-P-02-01-Sample_User'), '按负责人英文全名命名');
});

test('按名字认 key 时也认带英文名的新命名（官方接口不给尾号时）', async () => {
  const { p, sync } = await setup([{ ...key('k1', 'unit-P-01-01-Sample_User', 'f00d', 450.45, 200), tail: '', api_key: '' }], [unit({ owner_name: '示例甲' })], { ownerNames: { 示例甲: 'Sample User' } });
  await sync.run();
  assert.equal(p.keys.find((k) => k.id === 'k1').max_cost_dollars, 457.36, '按 unit-P-01-01-* 认出研究单元的 key');
});

test('资源岗要求新建 key 时，平台上已有带英文名的同名 key 也不重复建', async () => {
  const rows = [unit({ project_id: 'u2', project_code: 'P-02-01', api_quota: '120', has_key: false, key_hint: null })];
  const ops = [{ id: 'op11', project_id: 'u2', project_code: 'P-02-01', project_name: '示例研究单元', op: 'create', status: 'open', key_tail: null }];
  const clain = fakeClainWrite(rows, { ops });
  const { p, sync } = await setup([key('k7', 'unit-P-02-01-Sample_User', 'aaaa', 120, 0)], rows, { clain });
  await sync.run();
  assert.equal(p.keys.filter((k) => k.name.startsWith('unit-P-02-01')).length, 1, '没有建第二个 key');
  assert.equal(clain.done[0].ok, false);
  assert.match(clain.done[0].note, /平台上已经有 key/);
});

test('key 变动通报到群里：写清建了谁的 key、私聊了谁，不带完整 key', async () => {
  const rows = [unit({ project_id: 'u2', project_code: 'P-02-01', api_quota: '120', has_key: false, key_hint: null })];
  const clain = fakeClainWrite(rows);
  const announced = [];
  const sync = new UnitKeySync({ gr: null, clain, notify: () => {}, dm: async () => {}, announce: (t) => announced.push(t) });
  const p = fakePlatform([]);
  const gr = new GreatRouterClient({ gr: grConfig, mail, fetch: p.fetch });
  await gr.login();
  sync.gr = gr;
  await sync.run();
  assert.equal(announced.length, 1);
  assert.match(announced[0], /研究单元 API key 变动/);
  assert.match(announced[0], /P-02-01/);
  assert.match(announced[0], /已私聊发给负责人 虚构负责人/);
  assert.ok(!announced[0].includes('SECRETBODY'), '群里通报不能带完整 key');
});

test('没有变动就不往群里通报', async () => {
  const announced = [];
  const { sync } = await setup([key('k1', 'someone', 'f00d', 457.36, 200)], [unit()], { announce: (t) => announced.push(t) });
  await sync.run();
  assert.deepEqual(announced, []);
});

test('负责人被禁止私聊：不发，通报里写清楚是谁没收到', async () => {
  const rows = [unit({ project_id: 'u2', project_code: 'P-02-01', api_quota: '120', has_key: false, key_hint: null })];
  const clain = fakeClainWrite(rows);
  const p = fakePlatform([]);
  const gr = new GreatRouterClient({ gr: grConfig, mail, fetch: p.fetch });
  await gr.login();
  const announced = [];
  const sync = new UnitKeySync({ gr, clain, notify: () => {}, dm: async () => { throw new Error('已被禁止私聊'); }, announce: (t) => announced.push(t) });
  const r = await sync.run();
  assert.match(r.actions[0], /未私聊负责人 虚构负责人（已被禁止私聊）/);
  assert.match(announced[0], /未私聊负责人 虚构负责人/);
});

test('对账档位：按北京时间 00:00 起算，4 小时就是 0/4/8/12/16/20 点', () => {
  const at = (iso) => Date.parse(iso);
  const H = 3600_000;
  assert.equal(nextSlotMs(4 * H, at('2026-12-07T16:00:00Z')), 4 * H, '北京 00:00 → 下一次 04:00');
  assert.equal(nextSlotMs(4 * H, at('2026-12-07T16:00:01Z')), 4 * H - 1000, '过了整点一秒');
  assert.equal(nextSlotMs(4 * H, at('2026-12-07T19:59:00Z')), 60_000, '北京 03:59 → 1 分钟后');
  assert.equal(nextSlotMs(4 * H, at('2026-12-08T02:00:00Z')), 2 * H, '北京 10:00 → 12:00');
  assert.equal(nextSlotMs(4 * H, at('2026-12-07T15:30:00Z')), 30 * 60_000, '北京 23:30 → 次日 00:00');
  assert.equal(nextSlotMs(10 * 60_000, at('2026-12-07T16:05:00Z')), 5 * 60_000, '10 分钟档也对齐整点');
  assert.equal(nextSlotMs(0, at('2026-12-07T16:05:00Z')), 0, '不开启时返回 0');
});

test('console creation accepts 20 and 99 existing keys and stops at 100', async () => {
  for (const n of [20, 99, 100]) {
    const { gr, p } = await setup(Array.from({ length: n }, (_, i) => key('old' + i, 'example', 'aaaa', 1, 0)), []);
    if (n < 100) await gr.createKey('new', 1);
    else await assert.rejects(gr.createKey('overflow', 1), /上限 100/);
    assert.equal(p.keys.length, Math.min(100, n + 1));
  }
});

test('An ambiguous create stays blocked on subsequent runs', async () => {
  const rows = [unit({ project_id: 'u2', api_quota: '120', has_key: false, key_hint: null })];
  const clain = fakeClain(rows, [{ id: 'op1', project_id: 'u2', op: 'create', status: 'open' }]);
  const { gr, sync } = await setup([], rows, { clain });
  let calls = 0;
  gr.createKey = async () => { calls++; throw new Error('test failure'); };
  const r = await sync.run();
  assert.equal(calls, 1);
  assert.equal(r.warnings.filter(w => w.includes('test failure')).length, 1);
  clain.ops = [];
  await sync.run();
  assert.equal(calls, 1);
});

test('Hive gets a single sanitized delivery failure before the operation is closed', async () => {
  const rows = [unit({ project_id: 'u2', api_quota: '120', has_key: false, key_hint: null })];
  const clain = fakeClainWrite(rows, { ops: [{ id: 'op1', project_id: 'u2', op: 'create', status: 'open' }] });
  const notices = [];
  clain.callAction = async () => { throw new Error('close failed'); };
  const { sync } = await setup([], rows, { clain, dm: async () => { throw new Error('private error'); }, announce: t => notices.push(t) });
  await sync.run();
  assert.equal(notices.length, 1);
  assert.match(notices[0], /私聊失败/);
  assert.doesNotMatch(notices[0], /private error|SECRETBODY/);
});

test('Duplicate unit names freeze writes and generate one sanitized Hive alert per incident', async () => {
  const messages=[];
  const rows=[unit({has_key:false, key_hint:null})];
  const {p,sync}=await setup([key('a','unit-P-01-01','aa11',15,0),key('b','unit-P-01-01-example','bb22',15,0)],rows,{announce:async m=>messages.push(m)});
  await sync.run();
  await sync.run();
  assert.equal(messages.length,1);
  assert.match(messages[0],/P-01-01.*2 把/);
  assert.doesNotMatch(messages[0],/SECRETBODY|aa11|bb22/);
  assert.equal(p.keys.length,2);
  assert.ok(p.keys.every(k=>k.max_cost_dollars===15));
});

test('Unlimited budgets stay unlimited, even during manual reconciliation', async () => {
  const {p,sync}=await setup([key('a','unit-P-01-01','f00d',null,0)],[unit()]);
  await sync.run({manual:true});
  assert.equal(p.keys[0].max_cost_dollars,null);
});

test('Minute poll skips the platform when idle and never doubles a concurrent quota increase', async () => {
  const portal = fakeClain([unit()]);
  const {sync,p} = await setup([key('k1','unit-P-01-01','f00d',1,0)],[],{clain:portal,intervalMs:14400000});
  const n = p.calls.length;
  await sync.pollOrders();
  assert.equal(p.calls.length,n);
  portal.ops.push({id:'t',project_id:'u1',op:'quota',status:'open',api_quota:'457.36',current_key_id:'k1'});
  await Promise.all([sync.pollOrders(),sync.pollOrders()]);
  assert.equal(portal.done.length,1);
  assert.equal(p.keys[0].max_cost_dollars,457.36);
  assert.equal(p.calls.filter(c=>c.path.includes('set-limit')).length,1);
});
test('Manual reconciliation and the fast poll share a single writer', async () => {
  const portal = fakeClain([unit()],[{id:'t',project_id:'u1',op:'quota',status:'open',api_quota:'457.36',current_key_id:'k1'}]);
  const {sync,p} = await setup([key('k1','unit-P-01-01','f00d',1,0)],[],{clain:portal,intervalMs:14400000});
  await Promise.all([sync.pollOrders(),sync.run()]);
  assert.equal(portal.done.length,1);
  assert.equal(p.calls.filter(c=>c.path.includes('set-limit')).length,1);
});
test('Idle polling never applies unrequested changes or decreases', async () => {
  const portal = fakeClain([unit()],[{id:'t',project_id:'u1',op:'quota',status:'open',api_quota:'2',current_key_id:'k1'}]);
  const {sync,p} = await setup([key('k1','unit-P-01-01','f00d',500,0)],[],{clain:portal,intervalMs:14400000});
  await sync.pollOrders();
  assert.equal(p.keys[0].max_cost_dollars,500);
  assert.equal(portal.done.length,1);
});
