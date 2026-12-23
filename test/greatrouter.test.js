import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GreatRouterClient, SENDER } from '../src/greatrouter.js';
import { AgentBot } from '../src/bot.js';
import { SessionStore } from '../src/sessions.js';
import { createToolRegistry } from '../src/tools.js';
import { ClaudeProvider } from '../src/providers/claude.js';
import { FakeFeishu, fakeAnthropic, feishuEvent, silent, testConfig } from './helpers.js';

const gr = {
  baseUrl: 'https://gr.example.test',
  email: 'owner@example.test',
  stateFile: '',
  checkMs: 0,
  loginCooldownMs: 10 * 60_000,
  codeTimeoutMs: 1000,
  codeIntervalMs: 10,
};

/**
 * 假平台：/api/auth/send-email-code 记一次发码；email-login 收到对的验证码就发新令牌；
 * 其余接口要带有效令牌，否则 401。tokens：当前有效的令牌集合（测试里删掉就模拟失效）。
 */
function fakePlatform() {
  const calls = [];
  const valid = new Set();
  let issued = 0;
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body });
  const fetch = async (url, init = {}) => {
    const p = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : undefined;
    const auth = (init.headers?.Authorization || '').replace(/^Bearer /, '');
    calls.push({ method: init.method, path: p, body, auth });
    if (p === '/api/auth/send-email-code') return reply(200, { success: true });
    if (p === '/api/auth/email-login') {
      if (body.code !== '482913') return reply(400, { success: false, message: '验证码错误' });
      const t = `tok-${++issued}-${'x'.repeat(40)}`;
      valid.add(t);
      return reply(200, { success: true, data: { access_token: t, user: { email: body.email } } });
    }
    if (!valid.has(auth)) return reply(401, { success: false, message: 'unauthorized' });
    if (p === '/api/auth/me') return reply(200, { success: true, data: { user: { email: 'owner@example.test' }, balance: { balance_milli_cents: 960001092, total_recharged_milli_cents: 1385650236, total_consumed_milli_cents: 425649144 } } });
    if (p === '/api/api-keys/list') {
      return reply(200, { success: true, data: { api_keys: [
        { id: 'k1', name: 'unit-P001', key_prefix: 'sk-gr-abcd', api_key: 'sk-gr-abcd-FULLSECRET-beef', max_cost_dollars: 50, total_cost_dollars: 12.34567, status: 'active', last_used_at: '2026-11-30T01:00:00Z' },
        { id: 'k2', name: '旧 key', key_prefix: 'sk-gr-efgh', max_cost_dollars: null, total_cost_dollars: 0, status: 'active' },
      ] } });
    }
    return reply(404, { success: false, message: 'not found' });
  };
  return { fetch, calls, valid };
}

function fakeMail({ code = '482913' } = {}) {
  const waits = [];
  return {
    configured: true,
    mail: { host: 'imap.example.test' },
    waits,
    async waitForCode(opts) {
      waits.push(opts);
      if (!code) throw new Error('等了 1 秒没收到验证码邮件');
      return { code, subject: 'GreatRouter 验证码', date: new Date(), uid: 1 };
    },
  };
}

test('验证码邮件的发件人只认 greatrouter.com', () => {
  assert.ok(SENDER.test('GreatRouter <account@greatrouter.com>'));
  assert.ok(!SENDER.test('someone <account@greatrouter.com.evil.test>'));
  assert.ok(!SENDER.test('同事 <a@example.test>'));
});

test('第一次调接口时自动登录：先请平台发码，从邮箱取码，换令牌', async () => {
  const p = fakePlatform();
  const mail = fakeMail();
  const c = new GreatRouterClient({ gr, mail, fetch: p.fetch });
  const keys = await c.listKeys();
  assert.deepEqual(p.calls.slice(0, 3).map((x) => x.path), ['/api/auth/send-email-code', '/api/auth/email-login', '/api/api-keys/list']);
  assert.deepEqual(p.calls[0].body, { email: 'owner@example.test', type: 'login' });
  assert.deepEqual(p.calls[1].body, { email: 'owner@example.test', code: '482913' });
  assert.equal(mail.waits[0].from, SENDER);
  assert.ok(c.loggedIn);
  assert.equal(keys.length, 2);
  assert.deepEqual(keys[0], { id: 'k1', name: 'unit-P001', prefix: 'sk-gr-abcd', tail: 'beef', limit: 50, spent: 12.34567, status: 'active', lastUsedAt: '2026-11-30T01:00:00Z', createdAt: null });
  assert.ok(!JSON.stringify(keys).includes('FULLSECRET'), '完整 key 不该留下');
});

test('令牌失效（401）时记下寿命、重新登录、重试一次', async () => {
  let t = Date.parse('2026-11-30T00:00:00Z');
  const p = fakePlatform();
  const c = new GreatRouterClient({ gr: { ...gr, loginCooldownMs: 60_000 }, mail: fakeMail(), fetch: p.fetch, now: () => t });
  await c.me();
  t += 3 * 86_400_000; // 三天后
  p.valid.clear();
  const me = await c.me();
  assert.equal(me.email, 'owner@example.test');
  assert.equal(p.calls.filter((x) => x.path === '/api/auth/email-login').length, 2);
  const [life] = c.lifetimes;
  assert.equal(life.diedAt - life.loginAt, 3 * 86_400_000);
  assert.match(c.statusRows().find(([k]) => k === '令牌寿命')[1], /3\.0 天/);
});

test('两次登录至少隔一段时间：出错时不会一直往邮箱发验证码', async () => {
  const p = fakePlatform();
  const c = new GreatRouterClient({ gr, mail: fakeMail({ code: '' }), fetch: p.fetch });
  await assert.rejects(c.login(), /没收到验证码邮件/);
  await assert.rejects(c.login(), /刚尝试过登录/);
  assert.equal(p.calls.filter((x) => x.path === '/api/auth/send-email-code').length, 1);
});

test('同时来的几个请求只登录一次', async () => {
  const p = fakePlatform();
  const c = new GreatRouterClient({ gr, mail: fakeMail(), fetch: p.fetch });
  await Promise.all([c.listKeys(), c.me(), c.listKeys()]);
  assert.equal(p.calls.filter((x) => x.path === '/api/auth/send-email-code').length, 1);
});

test('定时检查：没登录过不主动登录；令牌失效时自动重新登录并私聊主人', async () => {
  const p = fakePlatform();
  const notes = [];
  const c = new GreatRouterClient({ gr: { ...gr, loginCooldownMs: 1 }, mail: fakeMail(), fetch: p.fetch, notify: (t) => notes.push(t) });
  assert.deepEqual(await c.check(), { ok: false, skipped: true });
  assert.equal(p.calls.length, 0);
  await c.login();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal((await c.check()).ok, true);
  p.valid.clear();
  const r = await c.check();
  assert.equal(r.relogged, true);
  assert.match(notes[0], /已自动用邮箱验证码重新登录/);
});

test('登录令牌存在状态文件里，重启后接着用', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rq-gr-'));
  const stateFile = path.join(dir, 'greatrouter.json');
  const p = fakePlatform();
  await new GreatRouterClient({ gr, mail: fakeMail(), fetch: p.fetch, stateFile }).login();
  const again = new GreatRouterClient({ gr, mail: fakeMail(), fetch: p.fetch, stateFile });
  assert.ok(again.loggedIn);
  await again.listKeys();
  assert.equal(p.calls.filter((x) => x.path === '/api/auth/send-email-code').length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('/gr：没登录时只显示状态、不自动登录；登录后列出 key 和已花金额', async () => {
  const config = testConfig({ OWNER_OPEN_ID: 'ou_owner' });
  const feishu = new FakeFeishu();
  const p = fakePlatform();
  const client = new GreatRouterClient({ gr, mail: fakeMail(), fetch: p.fetch });
  const provider = new ClaudeProvider({ client: fakeAnthropic([]), logger: silent });
  const tools = createToolRegistry({ config, feishu, github: null, logger: silent });
  const bot = new AgentBot({ config, feishu, provider, tools, sessions: new SessionStore({ maxMessages: 0, ttlMs: 0 }), gr: client, logger: silent });
  await bot.start();
  const send = (text) => bot.onEvent(feishuEvent(text, { user: 'ou_owner' }));
  const last = () => {
    const r = feishu.replies.at(-1);
    const id = r.content?.data?.card_id;
    return JSON.stringify(id ? feishu.cards[Number(id.split('_')[1]) - 1] : r);
  };

  await send('/gr');
  assert.equal(p.calls.length, 0, '没登录时不该去登录');
  assert.match(last(), /未登录/);
  await send('/gr 登录');
  assert.ok(client.loggedIn);
  assert.match(last(), /已登录 GreatRouter/);
  await send('/gr');
  const card = last();
  assert.ok(card.includes('2 个（平台上限 100），累计已花 $12.35'));
  assert.match(card, /unit-P001/);
  assert.ok(card.includes('已花 $12.35 / 上限 $50.00'));
  assert.ok(card.includes('$9600.01（累计充值 $13856.50，累计消费 $4256.49）'));
  assert.match(card, /不限额/);
  assert.ok(!card.includes('FULLSECRET'));

  await bot.onEvent(feishuEvent('/gr', { user: 'ou_someone' }));
  assert.match(last(), /仅管理员可用/);
});

/** 让某个方法的前 n 次请求抛网络错误（模拟代理抖动），其余照常 */
function flakyPlatform(kind, times) {
  const p = fakePlatform();
  let seen = 0;
  const fetch = async (url, init = {}) => {
    if (init.method === 'GET' && seen < times) {
      seen += 1;
      const err = new TypeError('fetch failed');
      err.cause = { code: kind, message: kind === 'ECONNRESET' ? 'socket hang up' : 'Connect Timeout Error' };
      throw err;
    }
    seen += init.method === 'GET' ? 1 : 0;
    return p.fetch(url, init);
  };
  return { fetch, calls: p.calls, get seen() { return seen; } };
}

test('读接口：连接被重置时自动重试，第二次成功', async () => {
  const p = flakyPlatform('ECONNRESET', 1);
  const c = new GreatRouterClient({ gr, mail: fakeMail(), fetch: p.fetch, retryDelayMs: 0 });
  await c.login();
  const keys = await c.listKeys();
  assert.equal(keys.length, 2);
  assert.equal(p.seen, 2);
});

test('读接口：重试用尽时报出具体网络原因，不是笼统的 fetch failed', async () => {
  const p = flakyPlatform('UND_ERR_CONNECT_TIMEOUT', 9);
  const c = new GreatRouterClient({ gr, mail: fakeMail(), fetch: p.fetch, retryDelayMs: 0 });
  await c.login();
  await assert.rejects(() => c.listKeys(), /连不上 GreatRouter：连接超时/);
  assert.equal(p.seen, 3, 'GET 一共试 3 次');
});

test('写接口不重试：POST 失败只发一次，免得重复建 key', async () => {
  const p = fakePlatform();
  const c = new GreatRouterClient({ gr, mail: fakeMail(), fetch: p.fetch, retryDelayMs: 0 });
  await c.login();
  let n = 0;
  c.fetchFn = async () => {
    n += 1;
    const err = new TypeError('fetch failed');
    err.cause = { code: 'ECONNRESET', message: 'socket hang up' };
    throw err;
  };
  const failWrite = c.fetchFn;
  c.fetchFn = async (url, init) => init.method === 'GET' ? Response.json({success:true,data:{api_keys:[]}}) : failWrite();
  await assert.rejects(() => c.createKey('unit-x', 5), /连接被重置/);
  assert.equal(n, 1);
});

test('返回 200 但不是 JSON：提示可能是登录页', async () => {
  const p = fakePlatform();
  const c = new GreatRouterClient({ gr, mail: fakeMail(), fetch: p.fetch });
  await c.login();
  const html = async (url, init = {}) => (init.method === 'GET'
    ? { ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } }
    : p.fetch(url, init));
  const d = new GreatRouterClient({ gr, mail: fakeMail(), fetch: html });
  d.oauth = null;
  await d.login();
  await assert.rejects(() => d.listKeys(), /不是 JSON/);
});
