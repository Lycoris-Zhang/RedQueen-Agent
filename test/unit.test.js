import test from 'node:test';
import assert from 'node:assert/strict';

import { loadConfig, parseEnv, providerLabel } from '../src/config.js';
import { looksLikeUnknownCommand, parseCommand } from '../src/commands.js';
import { extractMessageText, fitHistory, shouldRespond, sessionKeyOf } from '../src/message.js';
import { createToolRegistry, parseDocRef, serializeResult, validateInput } from '../src/tools.js';
import { GitHubClient } from '../src/github.js';
import { silent, testConfig } from './helpers.js';

test('parseEnv：注释、引号、BOM、CRLF', () => {
  const env = parseEnv('\uFEFFA=1\r\n# x\nB="hello # world"\nC=v # note\nD=\n');
  assert.deepEqual(env, { A: '1', B: 'hello # world', C: 'v', D: '' });
});

test('默认配置：Claude Sonnet 5.5 low，中台基线分支 nas-rewrite', () => {
  const config = testConfig();
  assert.equal(config.provider, 'claude');
  assert.equal(config.claude.model, 'claude-sonnet-5-5');
  assert.equal(config.claude.effort, 'low');
  assert.equal(config.claude.fallbacks, true);
  assert.equal(config.github.repo, 'whunextgen/whunextgen.github.io');
  assert.equal(config.github.baseBranch, 'nas-rewrite');
  assert.equal(config.systemPromptSource, 'file');
  assert.equal(providerLabel(config), 'Claude claude-sonnet-5-5（low）');
  assert.equal(providerLabel(testConfig({ CHAT_PROVIDER: 'codex' })), 'Codex gpt-6.2-sol（low）');
});

test('配置校验：缺飞书凭据、后端和 effort 写错都报错', () => {
  const { errors } = loadConfig({ CHAT_PROVIDER: 'deepseek', CLAUDE_EFFORT: 'ultra', OWNER_OPEN_ID: 'bad' });
  assert.ok(errors.some((e) => e.includes('FEISHU_APP_ID')));
  assert.ok(errors.some((e) => e.includes('CHAT_PROVIDER')));
  assert.ok(errors.some((e) => e.includes('CLAUDE_EFFORT')));
  assert.ok(errors.some((e) => e.includes('OWNER_OPEN_ID')));
});

test('命令解析：全角斜杠、句末标点、多余参数、未知命令', () => {
  assert.equal(parseCommand('／帮助').name, 'help');
  assert.equal(parseCommand('/new。').name, 'reset');
  assert.equal(parseCommand('/HELP').name, 'help');
  assert.deepEqual(parseCommand('/模型 claude').args, ['claude']);
  assert.equal(parseCommand('帮助'), null);
  assert.equal(looksLikeUnknownCommand('/帮主'), true);
  assert.equal(looksLikeUnknownCommand('/etc/hosts 是什么'), false);
  assert.equal(looksLikeUnknownCommand('/home 满了怎么办'), false);
  assert.equal(looksLikeUnknownCommand('/帮助'), false);
});

test('消息提取：text 去掉 @ 占位，post 拍平', () => {
  assert.deepEqual(
    extractMessageText({ message_type: 'text', content: JSON.stringify({ text: '@_user_1  看看 #12' }) }),
    { text: '看看 #12', supported: true },
  );
  const post = { title: '反馈', content: [[{ tag: 'text', text: '按钮' }, { tag: 'a', text: '链接', href: 'https://x' }]] };
  assert.equal(extractMessageText({ message_type: 'post', content: JSON.stringify(post) }).text, '反馈\n按钮链接 (https://x)');
  assert.equal(extractMessageText({ message_type: 'image', content: '{}' }).supported, false);
});

test('是否响应：机器人消息、白名单、群聊 @', () => {
  const config = testConfig({ ALLOWED_CHAT_IDS: 'oc_a' });
  const bot = { open_id: 'ou_bot' };
  const user = { sender_type: 'user' };
  assert.equal(shouldRespond({ message: { chat_type: 'p2p', chat_id: 'oc_a' }, sender: user, bot, config }), true);
  assert.equal(shouldRespond({ message: { chat_type: 'p2p', chat_id: 'oc_b' }, sender: user, bot, config }), false);
  assert.equal(shouldRespond({ message: { chat_type: 'p2p', chat_id: 'oc_a' }, sender: { sender_type: 'bot' }, bot, config }), false);
  const mentioned = { chat_type: 'group', chat_id: 'oc_a', mentions: [{ id: { open_id: 'ou_bot' } }] };
  const other = { chat_type: 'group', chat_id: 'oc_a', mentions: [{ id: { open_id: 'ou_x' } }] };
  assert.equal(shouldRespond({ message: mentioned, sender: user, bot, config }), true);
  assert.equal(shouldRespond({ message: other, sender: user, bot, config }), false);
  assert.equal(sessionKeyOf({ chat_type: 'group', chat_id: 'oc_a' }, 'ou_u'), 'oc_a:ou_u');
  assert.equal(sessionKeyOf({ chat_type: 'p2p', chat_id: 'oc_a' }, 'ou_u'), 'oc_a');
});

test('是否响应：别人的私聊默认不回，名单里的才回', () => {
  const config = testConfig({});
  const bot = { open_id: 'ou_bot' };
  const msg = { chat_type: 'p2p', chat_id: 'oc_dm' };
  const owner = { sender_type: 'user', sender_id: { open_id: 'ou_owner' } };
  const stranger = { sender_type: 'user', sender_id: { open_id: 'ou_stranger' } };
  const allowed = { sender_type: 'user', sender_id: { open_id: 'ou_ok' } };
  assert.equal(shouldRespond({ message: msg, sender: owner, bot, config, replyPrivate: () => false }), true);
  assert.equal(shouldRespond({ message: msg, sender: stranger, bot, config, replyPrivate: () => false }), false);
  assert.equal(shouldRespond({ message: msg, sender: allowed, bot, config, replyPrivate: (id) => id === 'ou_ok' }), true);
  // 不传 replyPrivate 时保持旧行为，旧调用方不受影响
  assert.equal(shouldRespond({ message: msg, sender: stranger, bot, config }), true);
});

test('上下文预算：按整条丢最老的，丢完以 user 开头', () => {
  const history = [];
  for (let i = 0; i < 20; i += 1) {
    history.push({ role: 'user', content: '问'.repeat(100) }, { role: 'assistant', content: '答'.repeat(100) });
  }
  const fitted = fitHistory(history, { budget: 1000 });
  assert.ok(fitted.tokens <= 1000);
  assert.ok(fitted.dropped > 0);
  assert.equal(fitted.messages[0].role, 'user');
  assert.equal(fitted.messages.length + fitted.dropped, 40);
  assert.equal(fitHistory(history, { budget: 1e9 }).dropped, 0);
});

test('工具参数校验', () => {
  const schema = {
    type: 'object',
    properties: { number: { type: 'integer', minimum: 1 }, state: { type: 'string', enum: ['open', 'closed'] } },
    required: ['number'],
    additionalProperties: false,
  };
  assert.equal(validateInput(schema, { number: 3 }), null);
  assert.match(validateInput(schema, {}), /缺少必填参数 number/);
  assert.match(validateInput(schema, { number: '3' }), /integer/);
  assert.match(validateInput(schema, { number: 0 }), /不能小于/);
  assert.match(validateInput(schema, { number: 1, state: 'x' }), /只能是/);
  assert.match(validateInput(schema, { number: 1, extra: true }), /未知参数/);
  assert.match(validateInput(schema, 'oops'), /JSON 对象/);
});

test('工具结果过长时截断并提示', () => {
  const text = serializeResult({ content: 'x'.repeat(40_000) });
  assert.ok(text.length < 31_000);
  assert.match(text, /已截断/);
});

test('飞书文档链接解析', () => {
  assert.deepEqual(parseDocRef('https://x.feishu.cn/docx/AbCdEf111111'), { kind: 'docx', token: 'AbCdEf111111' });
  assert.deepEqual(parseDocRef('https://x.feishu.cn/wiki/WikiToken1234'), { kind: 'wiki', token: 'WikiToken1234' });
  assert.equal(parseDocRef('不是链接'), null);
});

test('工具注册表：未知工具、参数错误、异常都变成错误结果而不是抛出', async () => {
  const config = testConfig();
  const tools = createToolRegistry({ config, feishu: null, github: null, logger: silent });
  assert.deepEqual(tools.names, ['get_current_time']);

  const unknown = await tools.execute('rm_rf', {});
  assert.equal(unknown.isError, true);
  const bad = await tools.execute('get_current_time', { tz: 'x' });
  assert.equal(bad.isError, true);
  assert.match(bad.content, /未知参数/);
  const now = await tools.execute('get_current_time', {});
  assert.equal(now.isError, false);
  assert.match(now.content, /Asia\/Shanghai/);
});

test('GitHub 工具：过滤 PR、带 token、错误信息清楚', async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url: String(url), init });
    if (String(url).includes('/issues?')) {
      return new Response(JSON.stringify([
        { number: 2, title: 'PR', pull_request: {}, labels: [], assignees: [] },
        { number: 1, title: '按钮错位', state: 'open', user: { login: 'a' }, labels: [{ name: 'bug' }], assignees: [{ login: 'b' }], html_url: 'u' },
      ]), { status: 200 });
    }
    return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
  };
  const github = new GitHubClient({ repo: 'o/r', token: 't0k', fetchImpl });
  const tools = createToolRegistry({ config: testConfig(), feishu: null, github, logger: silent });

  const listed = JSON.parse((await tools.execute('github_list_issues', { limit: 5 })).content);
  assert.equal(listed.count, 1);
  assert.deepEqual(listed.issues[0].labels, ['bug']);
  assert.equal(requests[0].init.headers.Authorization, 'Bearer t0k');

  const missing = await tools.execute('github_get_issue', { number: 999 });
  assert.equal(missing.isError, true);
  assert.match(missing.content, /404/);
});

test('代理：没配置时不动全局；配置后飞书域名自动直连', async () => {
  const http = await import('node:http');
  const { applyProxyFromEnv, redactProxy } = await import('../src/proxy.js');
  assert.equal(applyProxyFromEnv({}), null);
  assert.throws(() => applyProxyFromEnv({ HTTPS_PROXY: 'not a url' }), /不是合法的地址/);

  const env = { https_proxy: 'http://127.0.0.1:7897', NO_PROXY: 'internal.lab' };
  try {
    const result = applyProxyFromEnv(env);
    assert.equal(result.proxy, 'http://127.0.0.1:7897');
    assert.match(env.NO_PROXY, /^internal\.lab,/);
    assert.ok(env.NO_PROXY.split(',').includes('.feishu.cn'));
    assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7897');
  } finally {
    http.setGlobalProxyFromEnv({}); // 还原，避免影响其他测试
  }
  assert.equal(redactProxy('http://user:pass@192.0.2.1:8080/'), 'http://***@192.0.2.1:8080');
});

test('.env 里出现的键以 .env 为准：父进程注入的同名变量不会混进来', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { loadDotEnv } = await import('../src/config.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rq-env-'));
  const file = path.join(dir, '.env');
  fs.writeFileSync(file, 'CLAUDE_EFFORT=high\nANTHROPIC_API_KEY=\nANTHROPIC_BASE_URL=\nHTTPS_PROXY=\nNEW_KEY=1\n');
  // 模拟从 Claude Code 里启动：环境里带着它自己的变量
  const env = {
    CLAUDE_EFFORT: 'xhigh',
    ANTHROPIC_API_KEY: 'parent-key',
    ANTHROPIC_BASE_URL: 'https://parent-relay.example',
    https_proxy: 'http://parent:1',
    LOG_LEVEL: 'debug',
  };
  const { overridden } = loadDotEnv(file, env);
  assert.equal(env.CLAUDE_EFFORT, 'high');
  assert.equal('ANTHROPIC_API_KEY' in env, false, '空值 = 不设置');
  assert.equal('ANTHROPIC_BASE_URL' in env, false);
  assert.equal('https_proxy' in env, false, '代理变量大小写一起管');
  assert.equal(env.LOG_LEVEL, 'debug', '.env 没写的键沿用继承值');
  assert.equal(env.NEW_KEY, '1');
  assert.deepEqual(overridden.sort(), ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDE_EFFORT', 'HTTPS_PROXY'].sort());
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Claude 凭据：官方 Key 和中转 token 只能二选一，并显式传给 SDK', async () => {
  const { loadConfig } = await import('../src/config.js');
  const { ClaudeProvider } = await import('../src/providers/claude.js');
  const base = { FEISHU_APP_ID: 'cli_x', FEISHU_APP_SECRET: 's' };
  assert.ok(loadConfig({ ...base, ANTHROPIC_API_KEY: 'a', ANTHROPIC_AUTH_TOKEN: 'b' }).errors.some((e) => e.includes('只能填一个')));

  const relay = loadConfig({ ...base, ANTHROPIC_AUTH_TOKEN: 'tok', ANTHROPIC_BASE_URL: 'https://relay.example' }).config.claude;
  assert.equal(relay.authToken, 'tok');
  assert.equal(relay.baseUrl, 'https://relay.example');

  const saved = { ...process.env };
  try {
    // 即使环境里有别的凭据，客户端也只用显式传入的那个
    process.env.ANTHROPIC_API_KEY = 'parent-key';
    process.env.ANTHROPIC_BASE_URL = 'https://parent-relay.example';
    const viaRelay = new ClaudeProvider({ authToken: 'tok', baseUrl: 'https://relay.example', logger: silent });
    assert.equal(viaRelay.client.authToken, 'tok');
    assert.equal(viaRelay.client.apiKey, null);
    assert.equal(viaRelay.client.baseURL, 'https://relay.example');
    const official = new ClaudeProvider({ apiKey: 'sk-ant-api-x', logger: silent });
    assert.equal(official.client.apiKey, 'sk-ant-api-x');
    assert.equal(official.client.authToken, null);
    assert.equal(official.client.baseURL, 'https://api.anthropic.com');
  } finally {
    for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL']) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test('中台 MCP：只放行只读工具；只在主人私聊时出现和可执行', async () => {
  const { ClainMcp } = await import('../src/clain.js');
  const { createToolRegistry } = await import('../src/tools.js');
  const { testConfig, silent } = await import('./helpers.js');
  const sent = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    sent.push(body);
    const text = body.params?.name === 'set_unit_key' ? '{"ok":true,"hint":"sk-…abcd","owner":{"union_id":"on_x"}}' : '{"role":"member"}';
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text }] } }), { status: 200 });
  };
  const clain = new ClainMcp({ url: 'https://x/mcp', token: 'clain_test', fetchImpl });
  await assert.rejects(() => clain.call('call_action', { action: 'x' }), /不是只读工具/);
  await assert.rejects(() => clain.call('list_actions'), /不是只读工具/);
  assert.equal(sent.length, 0, '写操作根本不会发出请求');
  // 登记研究单元 key 是唯一开着的一件写操作，别的写操作仍走不通
  await assert.rejects(() => clain.call('set_unit_key', {}), /不是只读工具/);
  const saved = await clain.setUnitKey('00000000-0000-0000-0000-000000000001', 'sk-gr-abc');
  assert.equal(saved.ok, true);
  assert.equal(saved.owner.union_id, 'on_x');
  assert.equal(sent.at(-1).params.name, 'set_unit_key');
  assert.deepEqual(sent.at(-1).params.arguments, { project: '00000000-0000-0000-0000-000000000001', key: 'sk-gr-abc' });

  const tools = createToolRegistry({ config: testConfig(), feishu: {}, github: null, clain, logger: silent });
  const names = (ctx) => tools.definitions(ctx).map((d) => d.name).filter((n) => n.startsWith('clain_'));
  assert.deepEqual(names({ isOwner: true, chatType: 'p2p' }), ['clain_whoami', 'clain_list_views', 'clain_read_view']);
  assert.deepEqual(names({ isOwner: true, chatType: 'group' }), [], '群里不给，避免把主人的数据发给全群');
  assert.deepEqual(names({ isOwner: false, chatType: 'p2p' }), []);
  assert.deepEqual(names(), []);

  const denied = await tools.execute('clain_whoami', {}, { isOwner: false, chatType: 'p2p' });
  assert.equal(denied.isError, true);
  const ok = await tools.execute('clain_read_view', { view: 'project', filters: { active: true } }, { isOwner: true, chatType: 'p2p' });
  assert.equal(ok.isError, false, ok.content);
  assert.deepEqual(sent.at(-1).params, { name: 'read_view', arguments: { view: 'project', limit: 50, filters: { active: 'true' } } });
});

test('splitLines：长文本按行拆段、不丢内容；代码块跨段时补围栏', async () => {
  const { splitLines } = await import('../src/text.js');
  assert.deepEqual(splitLines('短文本', 1000), ['短文本']);

  const lines = Array.from({ length: 300 }, (_, i) => `line ${i}`);
  const parts = splitLines(lines.join('\n'), 500);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((p) => p.length <= 500));
  assert.equal(parts.join('\n').split('\n').filter((l) => l.startsWith('line ')).length, 300);

  const code = ['```js', ...lines, '```'].join('\n');
  for (const p of splitLines(code, 500)) assert.equal((p.match(/^```/gm) || []).length % 2, 0, '每段围栏必须成对');

  const hard = splitLines('x'.repeat(1250), 500);
  assert.equal(hard.join('').length, 1250);
});

test('pageRows：按整行装预算，装不下的告诉模型从哪行接着读', async () => {
  const { pageRows } = await import('../src/tools.js');
  const rows = Array.from({ length: 10 }, (_, i) => ({ id: i, pad: 'x'.repeat(100) }));
  const r = pageRows({ rows, count: 10 }, { offset: 0, limit: 10, fetched: 10, budget: 500 });
  assert.ok(r.rows.length < 10 && r.rows.length > 0);
  assert.equal(r.paging.next_offset, r.rows.length);
  const r2 = pageRows({ rows, count: 10 }, { offset: r.rows.length, limit: 10, fetched: 10, budget: 100_000 });
  assert.equal(r2.rows[0].id, r.rows.length);
  // 全部装得下，且没顶到请求上限：没有 next_offset
  const all = pageRows({ rows: rows.slice(0, 3) }, { offset: 0, limit: 50, fetched: 50 });
  assert.equal(all.paging.next_offset, undefined);
  assert.equal(all.rows.length, 3);
});

test('Long code fence headers cannot stall splitting and emoji stay intact', async () => {
  const { splitLines } = await import('../src/text.js');
  const chunks = splitLines(String.fromCharCode(96).repeat(3) + 'x'.repeat(4000), 200);
  assert.ok(chunks.length > 1 && chunks.every(p => p.length <= 200));
  const emoji = 'a' + '🧪'.repeat(500);
  const parts = splitLines(emoji, 200);
  assert.equal(parts.join(''), emoji);
  assert.ok(parts.every(p => p.isWellFormed()));
});

test('Portal paging never recommends offsets above the read limit', async () => {
  const { pageRows } = await import('../src/tools.js');
  const result = pageRows({ rows: Array(500).fill({}) }, { offset: 450, limit: 50, fetched: 500 });
  assert.equal(result.paging.next_offset, undefined);
  assert.match(result.paging.note, /上限/);
});
