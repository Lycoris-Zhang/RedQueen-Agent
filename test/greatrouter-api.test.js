import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GreatRouterClient } from '../src/greatrouter.js';
import { UnitKeySync } from '../src/unitkeys.js';

const grConfig = { baseUrl: 'https://gr.example.test', email: 'owner@example.test', stateFile: '', checkMs: 0, loginCooldownMs: 60_000, codeTimeoutMs: 1000, codeIntervalMs: 10 };

/** 假的主账户授权：access() 给令牌，换令牌时记下来 */
function fakeOauth({ token = 'access-1', rotateAfter = Infinity } = {}) {
  let issued = 0;
  return {
    get authorized() { return true; },
    invalidated: 0,
    async access() {
      issued += 1;
      return issued > rotateAfter ? `${token}-new` : token;
    },
    invalidate() { this.invalidated += 1; },
  };
}

/**
 * 假平台（官方 /api/v1）：key 存在内存里。keyShape 模拟平台真实的字段名。
 * 先要求旧的访问令牌，收到新令牌才放行——用来测 401 后自动续期。
 */
function fakeV1(initial = [], { expireFirst = false } = {}) {
  const keys = initial.map((k) => ({ ...k }));
  const calls = [];
  let n = 0;
  let mustExpire = expireFirst;
  const reply = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const p = u.pathname;
    const body = init.body ? JSON.parse(init.body) : undefined;
    const auth = (init.headers?.Authorization || '').replace(/^Bearer /, '');
    calls.push({ method: init.method, path: p, body, auth });
    if (mustExpire && auth === 'access-1') { mustExpire = false; return reply(401, { error: 'invalid_token', error_description: '令牌过期' }); }
    if (p === '/api/v1/balance') return reply(200, { balance_milli_cents: 929724514, total_recharged_milli_cents: 1385650236, total_consumed_milli_cents: 425649144 });
    if (p === '/api/v1/keys' && init.method === 'GET') {
      return reply(200, { keys: keys.map((k) => ({ id: k.id, name: k.name, key_prefix: k.prefix, tail: k.tail, max_cost_dollars: k.limit, total_cost_dollars: k.spent, status: k.status ?? 'active', last_used_at: k.lastUsedAt ?? null })) });
    }
    if (p === '/api/v1/keys' && init.method === 'POST') {
      n += 1;
      const id = 100 + n;
      const full = `sk-gr-new-SECRETBODY-${String(n).padStart(4, '0')}`;
      keys.push({ id: String(id), name: body.name, prefix: 'sk-gr-new', limit: body.max_cost_dollars, spent: 0, tail: full.slice(-4), full });
      return reply(200, { id, name: body.name, api_key: full, max_cost_dollars: body.max_cost_dollars });
    }
    const m = p.match(/^\/api\/v1\/keys\/([^/]+)\/(limit|disable)$/);
    if (m) {
      const k = keys.find((x) => String(x.id) === m[1]);
      if (!k) return reply(404, { error: 'not_found' });
      if (m[2] === 'limit') k.limit = body.max_cost_dollars;
      else k.status = 'disabled';
      return reply(200, { ok: true });
    }
    return reply(404, { error: 'not_found' });
  };
  return { fetch, keys, calls };
}

const client = (p, oauth = fakeOauth()) => new GreatRouterClient({ gr: grConfig, mail: { configured: true }, oauth, fetch: p.fetch });

test('主账户授权后走官方接口：列 key 的字段名归一', async () => {
  const p = fakeV1([{ id: 'k1', name: 'unit-P01', prefix: 'sk-gr-abcd', limit: 50, spent: 12.34, tail: 'beef', lastUsedAt: '2026-11-30T01:00:00Z' }]);
  const gr = client(p);
  assert.equal(gr.oauthReady, true);
  const keys = await gr.listKeys();
  assert.deepEqual(keys, [{ id: 'k1', name: 'unit-P01', prefix: 'sk-gr-abcd', tail: 'beef', limit: 50, spent: 12.34, status: 'active', lastUsedAt: '2026-11-30T01:00:00Z', createdAt: null }]);
  assert.equal(p.calls[0].auth, 'access-1', '带的是 OAuth 访问令牌');
  assert.ok(!p.calls.some((c) => c.path.startsWith('/api/api-keys')), '不再碰控制台私有接口');
});

test('官方接口给的是毫分（max_cost_milli_cents）：上限和已花按美元读出来，不能当成没有上限', async () => {
  const k = GreatRouterClient.normalizeKey({
    id: 8001, key_name: 'unit-P-14-01', key_prefix: 'sk-gr-demo', status: 'active',
    total_calls: 3, total_cost_milli_cents: 120000, budget_period: 'lifetime', max_cost_milli_cents: 15000, last_used_at: null,
  });
  assert.equal(k.limit, 0.15);
  assert.equal(k.spent, 1.2);
  assert.equal(k.tail, '', '官方接口不给完整 key，尾号认不出');
  // 控制台接口（美元）照旧
  assert.equal(GreatRouterClient.normalizeKey({ id: '1', max_cost_dollars: 50, total_cost_dollars: 12.5 }).limit, 50);
  assert.equal(GreatRouterClient.normalizeKey({ id: '1', max_cost_dollars: 50, total_cost_dollars: 12.5 }).spent, 12.5);
  // 真的没设上限：仍是 null
  assert.equal(GreatRouterClient.normalizeKey({ id: '2', max_cost_milli_cents: null }).limit, null);
});

test('建 key：带上 operation_id 和上限，平台直接返回完整 key', async () => {
  const p = fakeV1();
  const gr = client(p);
  const made = await gr.createKey('unit-P02', 120);
  const call = p.calls.find((c) => c.path === '/api/v1/keys' && c.method === 'POST');
  assert.equal(call.body.name, 'unit-P02');
  assert.equal(call.body.max_cost_dollars, 120);
  assert.match(call.body.operation_id, /^[A-Za-z0-9_-]{16,80}$/);
  assert.equal(made.id, '101');
  assert.equal(made.tail, '0001');
  assert.match(made.key, /^sk-gr-new-SECRETBODY/);
});

test('Only increases are allowed by default, disable is unavailable', async () => {
  const p = fakeV1([{ id: 'k1', name: 'unit-P01', limit: 50, spent: 0 }]);
  const gr = client(p);
  await gr.setLimit('k1', 88.888);
  const call = p.calls.find((c) => c.path === '/api/v1/keys/k1/limit');
  assert.deepEqual(call.body, { max_cost_dollars: 88.89, budget_period: 'lifetime' });
  await assert.rejects(gr.setLimit('k1', 1), /禁止/);
  assert.equal(gr.deleteKey, undefined);
});

test('访问令牌失效（401）：清掉旧令牌、续期后重试一次', async () => {
  const p = fakeV1([{ id: 'k1', name: 'unit-P01', limit: 50, spent: 0 }], { expireFirst: true });
  const oauth = fakeOauth({ rotateAfter: 1 }); // 第二次取令牌时续期出了新令牌
  const gr = client(p, oauth);
  const keys = await gr.listKeys();
  assert.equal(keys.length, 1);
  assert.equal(oauth.invalidated, 1);
  const auths = p.calls.map((c) => c.auth);
  assert.deepEqual(auths, ['access-1', 'access-1-new'], '第一次用旧令牌，续期后重试');
});

test('余额从官方接口读', async () => {
  const gr = client(fakeV1());
  const me = await gr.me();
  assert.equal(me.balance, 9297.24514);
  assert.equal(me.recharged, 13856.50236);
});

test('没有主账户授权时仍走原来的控制台接口（不影响 /gr）', async () => {
  const called = [];
  const fetch = async (url, init = {}) => {
    const p = new URL(url).pathname;
    called.push(p);
    if (p === '/api/auth/send-email-code') return { ok: true, status: 200, json: async () => ({ success: true }) };
    if (p === '/api/auth/email-login') return { ok: true, status: 200, json: async () => ({ success: true, data: { access_token: 'tok-'.padEnd(40, 'x') } }) };
    return { ok: true, status: 200, json: async () => ({ success: true, data: { user: {}, balance: {} } }) };
  };
  const mail = { configured: true, mail: { host: 'imap.example.test' }, async waitForCode() { return { code: '111111' }; } };
  const gr = new GreatRouterClient({ gr: grConfig, mail, oauth: { authorized: false }, fetch });
  await gr.me();
  assert.ok(called.includes('/api/auth/me'), '走控制台的 /api/auth/me');
  assert.ok(!called.some((p) => p.startsWith('/api/v1/')), '没授权就不碰官方接口');
});

/** 对账整条链路在官方接口上跑通 */
function fakeClain(rows) {
  return { enabled: true, async call(name, args) { assert.equal(args.view, 'unit_api_key'); return JSON.stringify({ rows }); } };
}

test('官方接口上对账：没有 key 的研究单元自动建 key，已有的按累计换得调上限', async () => {
  const p = fakeV1([
    { id: 'k1', name: 'old', prefix: 'sk-gr-x', tail: 'f00d', limit: 450.45, spent: 200 },
  ]);
  const gr = client(p);
  const notes = [];
  const sync = new UnitKeySync({ gr, clain: fakeClain([
    { project_id: 'u1', project_code: 'P-01-01', project_name: '甲', api_quota: '457.36', api_unit: '美元', has_key: true, key_hint: 'sk-…f00d' },
    { project_id: 'u2', project_code: 'P-02-01', project_name: '乙', api_quota: '120', api_unit: '美元', has_key: false, key_hint: null },
  ]), notify: (t) => notes.push(t) });
  const r = await sync.run();
  assert.equal(p.keys.find((k) => k.id === 'k1').limit, 457.36);
  const made = p.keys.find((k) => k.name === 'unit-P-02-01');
  assert.ok(made, '给没有 key 的研究单元建了 key');
  assert.equal(made.limit, 120);
  assert.match(r.actions.join('；'), /P-01-01.*上限 \$450\.45 → \$457\.36/);
  assert.match(r.actions.join('；'), /P-02-01「乙」 建了 key「unit-P-02-01」/);
  assert.equal(notes.filter((t) => t.includes('SECRETBODY')).length, 1, '完整 key 只私聊发一次');
  assert.ok(!JSON.stringify(r).includes('SECRETBODY'));
});

test('定时对账：只有主账户授权、没有控制台登录令牌也照常对', async () => {
  const p = fakeV1([{ id: 'k1', name: 'old', tail: 'f00d', limit: 50, spent: 0 }]);
  const gr = client(p);
  assert.equal(gr.loggedIn, false, '没有控制台的登录令牌');
  assert.equal(gr.oauthReady, true);
  const sync = new UnitKeySync({ gr, clain: fakeClain([{ project_id: 'u1', project_code: 'P-01-01', project_name: '甲', api_quota: '80', api_unit: '美元', has_key: true, key_hint: 'sk-…f00d' }]), notify: () => {} });
  const r = await sync.tick();
  assert.equal(r.actions.length, 1);
  assert.equal(p.keys.find((k) => k.id === 'k1').limit, 80);
});

test('OAuth creation accepts the 100th key and blocks the 101st', async () => {
  const p = fakeV1(Array.from({ length: 99 }, (_, i) => ({ id: 'old' + i, name: 'old' + i })));
  const gr = client(p);
  await gr.createKey('last', 1);
  assert.equal((await gr.listKeys()).length, 100);
  await assert.rejects(gr.createKey('overflow', 1), /上限 100/);
});

test('console creation sets the cap before revealing only the newly created key', async () => {
  const gr = new GreatRouterClient({ gr: grConfig });
  let created = false;
  const calls = [];
  const respond = async (method, path) => {
    calls.push(path);
    if (path.endsWith('/list')) return { api_keys: created ? [{ id: 42, name: 'example', can_reveal: true }] : [] };
    if (path.endsWith('/create')) created = true;
    if (path.endsWith('/reveal')) return { api_key: 'sk-gr-test-' + '0'.repeat(6) + '7890' };
  };
  gr.login = async () => {};
  gr.fetchFn = async (url, init) => Response.json({success:true,data:await respond(init.method,new URL(url).pathname)});
  const made = await gr.createKey('example', 5);
  assert.equal(made.tail, '7890');
  assert.deepEqual(calls.slice(-2), ['/api/api-keys/set-limit/42', '/api/api-keys/42/reveal']);
  await assert.rejects(gr.revealKey({ id: 7, can_reveal: false }), /权限/);
  assert.equal(calls.length, 5);
});

test('Only a verified owner in DM or Hive may reduce an exact budget', async () => {
  for (const [sender, chatType, chatId, expected, allowed] of [
    ['other','p2p','dm',50,false], ['other','group','hive',50,false],
    ['owner','group','elsewhere',50,false], ['owner','group','hive',49,false],
    ['owner','group','hive',50,true], ['owner','p2p','dm',50,true],
  ]) {
    const p = fakeV1([{id:'k1',name:'unit-P-01-01',limit:50,spent:0}]);
    const gr = new GreatRouterClient({gr:{...grConfig,unitChatId:'hive'},ownerOpenId:'owner',oauth:fakeOauth(),fetch:p.fetch});
    const result = gr.setLimit('k1', 10, {sender,chatType,chatId,expected,code:'P-01-01',amount:10});
    if (allowed) await result;
    else await assert.rejects(result);
    assert.equal(p.calls.filter(c=>c.method==='PUT').length,allowed?1:0);
  }
});

test('Create rechecks the platform immediately before POST, including legacy unit names', async () => {
  const p = fakeV1([{id:'k1',name:'unit-P-01-01-example',limit:50,spent:0}]);
  await assert.rejects(client(p).createKey('unit-P-01-01-other',50,'unit-P-01-01'), /禁止重复创建/);
  assert.equal(p.calls.filter(c=>c.method==='POST').length,0);
});
