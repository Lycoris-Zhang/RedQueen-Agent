import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import os from 'node:os';
import path from 'node:path';

import { ccEnv, ClaudeCodeBridge, describeTool, findClaudeExecutable, parseRepos } from '../src/cc.js';
import { QuotaSwitch } from '../src/providers/quota.js';
import { ccAction } from '../src/commands.js';
import { AgentBot } from '../src/bot.js';
import { SessionStore } from '../src/sessions.js';
import { createToolRegistry } from '../src/tools.js';
import { ClaudeProvider } from '../src/providers/claude.js';
import { FakeFeishu, fakeAnthropic, feishuEvent, silent, testConfig } from './helpers.js';

const REPO_DIR = os.tmpdir(); // 一定存在的目录

/**
 * 假的 claude 进程。script(child, msg) 在每收到一行 stdin JSON 时被调用，
 * 用 child.emitLine(obj) 输出 stream-json，用 child.exit(code) 结束。
 */
function fakeSpawn(script) {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    if (cmd === 'taskkill') {
      const target = calls.find((c) => String(c.child.pid) === args[1])?.child;
      target?.exit(1);
      return new EventEmitter();
    }
    const child = new EventEmitter();
    child.pid = 1000 + calls.length;
    child.exitCode = null;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.written = [];
    child.emitLine = (obj) => child.stdout.write(`${JSON.stringify(obj)}\n`);
    child.exit = (code = 0) => {
      if (child.exitCode !== null) return;
      child.exitCode = code;
      child.stdout.end();
      setImmediate(() => child.emit('close', code));
    };
    child.kill = () => child.exit(1);
    let buf = '';
    child.stdin = {
      write(chunk) {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const msg = JSON.parse(buf.slice(0, i));
          buf = buf.slice(i + 1);
          child.written.push(msg);
          setImmediate(() => script(child, msg, calls.length));
        }
        return true;
      },
      end() {
        setImmediate(() => child.exit(0));
      },
    };
    calls.push({ cmd, args, opts, child });
    return child;
  };
  spawn.calls = calls;
  return spawn;
}

const result = (text, extra = {}) => ({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: 'sess-1', total_cost_usd: 0.12, ...extra });
const say = (text) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const toolUse = (name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } });
const askTool = (id, name, input) => ({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: name, input, decision_reason: 'This command requires approval' } });

function bridge(script, env = {}) {
  const config = testConfig({ CC_REPOS: `红皇后=${REPO_DIR};中台=${path.join(REPO_DIR, 'cc-portal-不存在')}`, ...env });
  const spawn = fakeSpawn(script);
  const cc = new ClaudeCodeBridge({ config, logger: silent, spawn, findExecutable: () => 'C:/fake/claude.exe', stateFile: '' });
  return { cc, spawn, config };
}

test('CC_REPOS 解析：名字=目录，分号分隔，重名只留第一个', () => {
  assert.deepEqual(parseRepos('红皇后=D:\\RedQueen\\repo; 中台 = D:\\cc\\portal;红皇后=X'), [
    { name: '红皇后', dir: 'D:\\RedQueen\\repo' },
    { name: '中台', dir: 'D:\\cc\\portal' },
  ]);
  assert.deepEqual(parseRepos(''), []);
  assert.throws(() => testConfig({ CC_REPOS: '红皇后=relative/dir' }), /绝对路径/);
});

test('找 claude.exe：取 VS Code 插件里版本最新的', () => {
  const home = 'C:/Users/u';
  const dirs = ['anthropic.claude-code-2.1.9-win32-x64', 'anthropic.claude-code-2.1.318-win32-x64', 'ms-python.python-1'];
  const exe = findClaudeExecutable({ home, readdir: () => dirs, exists: () => true });
  assert.match(exe, /claude-code-2\.1\.318/);
  assert.equal(findClaudeExecutable({ home, readdir: () => { throw new Error('ENOENT'); } }), '');
});

test('进程环境：去掉凭据和父会话变量，只给模型中转的地址和 token', () => {
  const config = testConfig({ ANTHROPIC_BASE_URL: 'https://relay.example', ANTHROPIC_AUTH_TOKEN: 'relay-token' });
  const env = ccEnv(config, { PATH: 'x', GITHUB_TOKEN: 'gh', FEISHU_APP_SECRET: 's', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'p', HTTPS_PROXY: 'http://proxy' });
  assert.equal(env.PATH, 'x');
  assert.equal(env.HTTPS_PROXY, 'http://proxy');
  assert.equal(env.ANTHROPIC_BASE_URL, 'https://relay.example');
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'relay-token');
  for (const k of ['GITHUB_TOKEN', 'FEISHU_APP_SECRET', 'CLAUDECODE', 'CLAUDE_CODE_SESSION_ID']) assert.equal(env[k], undefined, k);
});

test('/cc 子命令中英文都认，空参数是看状态', () => {
  assert.equal(ccAction(''), 'status');
  assert.equal(ccAction('开'), 'on');
  assert.equal(ccAction('不批'), 'deny');
  assert.equal(ccAction('Y'), 'allow');
  assert.equal(ccAction('乱写'), '');
  assert.equal(describeTool('Bash', { command: 'npm test' }), 'Bash：npm test');
});

test('跑一轮：流式文字和步骤，记住会话，下一条用 --resume 接着聊', async () => {
  const { cc, spawn } = bridge((child, msg) => {
    if (msg.type !== 'user') return;
    child.emitLine({ type: 'system', subtype: 'init', session_id: 'sess-1' });
    child.emitLine(toolUse('Read', { file_path: 'src/bot.js' }));
    child.emitLine(say('看完了。'));
    child.emitLine(result('看完了，没问题。'));
  });
  const texts = [];
  const steps = [];
  const r = await cc.run({ text: '看看 bot.js', onText: (t) => texts.push(t), onStep: (s) => steps.push(s) });
  assert.equal(r.text, '看完了，没问题。');
  assert.equal(r.sessionId, 'sess-1');
  assert.equal(r.cost, 0.12);
  assert.deepEqual(texts, ['看完了。']);
  assert.deepEqual(steps, ['读 src/bot.js']);
  const first = spawn.calls[0];
  assert.equal(first.opts.cwd, REPO_DIR);
  assert.ok(first.args.includes('auto'));
  assert.ok(!first.args.includes('--resume'));
  assert.deepEqual(first.child.written[0], { type: 'user', message: { role: 'user', content: '看看 bot.js' } });
  assert.equal(cc.running, false);

  await cc.run({ text: '再看看' });
  const second = spawn.calls[1].args;
  assert.equal(second[second.indexOf('--resume') + 1], 'sess-1');
});

test('要审批的命令：通知主人，批了才答复 allow；同一条命令这一轮不再问', async () => {
  const approvals = [];
  const { cc } = bridge((child, msg) => {
    if (msg.type === 'user') return child.emitLine(askTool('r1', 'Bash', { command: 'npm test' }));
    if (msg.type === 'control_response' && msg.response.request_id === 'r1') return child.emitLine(askTool('r2', 'Bash', { command: 'npm test' }));
    if (msg.type === 'control_response' && msg.response.request_id === 'r2') child.emitLine(result('测试通过'));
  });
  const running = cc.run({ text: '跑测试', onApproval: (req) => approvals.push(req) });
  while (!cc.pending) await new Promise((r) => setImmediate(r));
  assert.equal(cc.pending.summary, 'Bash：npm test');
  assert.equal(cc.answer(true), true);
  const r = await running;
  assert.equal(r.text, '测试通过');
  assert.equal(approvals.length, 1, '同一条命令只问一次');
  assert.equal(cc.answer(true), false, '没有待批的了');
});

test('不批：带上原因告诉 Claude Code', async () => {
  let response;
  const { cc } = bridge((child, msg) => {
    if (msg.type === 'user') return child.emitLine(askTool('r1', 'Bash', { command: 'git push' }));
    if (msg.type === 'control_response') {
      response = msg.response.response;
      child.emitLine(result('好的，没有推送。'));
    }
  });
  const running = cc.run({ text: '推上去' });
  while (!cc.pending) await new Promise((r) => setImmediate(r));
  cc.answer(false, '先别推');
  await running;
  assert.deepEqual(response, { behavior: 'deny', message: '主人不批准：先别推' });
});

test('审批超时按不批处理', async () => {
  let response;
  const { cc } = bridge((child, msg) => {
    if (msg.type === 'user') return child.emitLine(askTool('r1', 'Bash', { command: 'rm -rf build' }));
    if (msg.type === 'control_response') {
      response = msg.response.response;
      child.emitLine(result('没有执行。'));
    }
  });
  cc.config.cc.approvalTimeoutMs = 20;
  await cc.run({ text: '清一下' });
  assert.equal(response.behavior, 'deny');
  assert.match(response.message, /没有批准/);
});

test('/cc 停：等审批时中断，结束进程', async () => {
  const { cc } = bridge((child, msg) => {
    if (msg.type === 'user') child.emitLine(askTool('r1', 'Bash', { command: 'npm run build' }));
  });
  const running = cc.run({ text: '构建' });
  while (!cc.pending) await new Promise((r) => setImmediate(r));
  assert.equal(cc.stop(), true);
  const r = await running;
  assert.equal(r.stopped, true);
  assert.equal(cc.running, false);
});

test('会话不存在时开新会话重来一次', async () => {
  const { cc, spawn } = bridge((child, msg, n) => {
    if (msg.type !== 'user') return;
    if (n === 1) {
      child.stderr.write('No conversation found with session ID: old\n');
      return child.exit(1);
    }
    child.emitLine(result('好了', { session_id: 'sess-new' }));
  });
  cc.state.sessions['红皇后'] = 'old';
  const r = await cc.run({ text: '继续' });
  assert.equal(r.text, '好了');
  assert.equal(cc.state.sessions['红皇后'], 'sess-new');
  assert.ok(spawn.calls[0].args.includes('--resume'));
  assert.ok(!spawn.calls[1].args.includes('--resume'));
});

test('仓库目录不存在、没结果就退出：都给出原因', async () => {
  const { cc } = bridge((child, msg) => {
    if (msg.type === 'user') {
      child.stderr.write('Not logged in\n');
      child.exit(1);
    }
  });
  const r = await cc.run({ text: 'hi' });
  assert.match(r.error, /没有给出结果就退出了.*Not logged in/s);
  assert.equal(cc.switchTo('中台').ok, true);
  await assert.rejects(cc.run({ text: 'hi' }), /仓库目录不存在/);
  assert.equal(cc.switchTo('不存在').ok, false);
});

function botSetup(script) {
  const { cc, spawn, config } = bridge(script);
  const feishu = new FakeFeishu();
  const provider = new ClaudeProvider({ client: fakeAnthropic([{ content: [{ type: 'text', text: '红皇后回答' }], stop_reason: 'end_turn' }]), logger: silent });
  const tools = createToolRegistry({ config, feishu, github: null, logger: silent });
  const bot = new AgentBot({ config, feishu, provider, tools, sessions: new SessionStore({ maxMessages: 0, ttlMs: 0 }), cc, logger: silent });
  return { bot, feishu, cc, spawn };
}

const owner = (text, opts = {}) => feishuEvent(text, { user: 'ou_owner', ...opts });
const texts = (feishu) => feishu.replies.filter((r) => r.msgType === 'text').map((r) => r.text);

test('飞书：/cc 开 之后主人私聊交给 Claude Code，群里和别人不受影响，/cc 关 恢复', async () => {
  const { bot, feishu, spawn } = botSetup((child, msg) => {
    if (msg.type === 'user') child.emitLine(result(`CC 收到：${msg.message.content}`));
  });
  await bot.start();
  await bot.onEvent(feishuEvent('/cc 开', { user: 'ou_someone' }));
  assert.match(texts(feishu).at(-1), /仅管理员可用/);
  await bot.onEvent(owner('/cc 开', { chatType: 'group', mentions: [{ id: { open_id: 'ou_bot' } }] }));
  assert.match(texts(feishu).at(-1), /只能在私聊/);

  await bot.onEvent(owner('/cc 开'));
  assert.match(texts(feishu).at(-1), /已接入 Claude Code/);
  await bot.onEvent(owner('改一下 README'));
  assert.equal(spawn.calls.length, 1);
  const card = feishu.cards.at(-1);
  assert.match(card.header.title.content, /Claude Code · 红皇后/);
  assert.equal(feishu.last(`card_${feishu.cards.length}`, 'answer'), 'CC 收到：改一下 README');
  assert.match(feishu.last(`card_${feishu.cards.length}`, 'status'), /Claude Code · 红皇后 .*约 \$0\.12/);

  await bot.onEvent(feishuEvent('你好', { user: 'ou_someone' }));
  assert.equal(spawn.calls.length, 1, '别人私聊仍由红皇后回答');

  await bot.onEvent(owner('/cc 关'));
  assert.match(texts(feishu).at(-1), /已断开/);
  await bot.onEvent(owner('你好'));
  assert.equal(spawn.calls.length, 1);
});

test('飞书：要审批时发提示卡，/cc 批 后继续；等审批时发普通消息只提醒', async () => {
  const { bot, feishu, cc } = botSetup((child, msg) => {
    if (msg.type === 'user') return child.emitLine(askTool('r1', 'Bash', { command: 'git push origin main' }));
    if (msg.type === 'control_response') child.emitLine(result(msg.response.response.behavior === 'allow' ? '已推送' : '没推送'));
  });
  await bot.start();
  await bot.onEvent(owner('/cc 开'));
  const running = bot.onEvent(owner('推上去'));
  while (!cc.pending) await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  const ask = feishu.cards.find((c) => c.header.title.content.includes('要你批准'));
  assert.ok(ask, '发了审批卡');
  assert.match(ask.body.elements[0].content, /git push origin main/);

  await bot.onEvent(owner('怎么还没好'));
  assert.match(texts(feishu).at(-1), /在等你审批：Bash：git push origin main/);

  await bot.onEvent(owner('/cc 批'));
  assert.match(texts(feishu).at(-1), /已批准/);
  await running;
  assert.match(feishu.last(`card_${feishu.cards.findIndex((c) => c.header.title.content.startsWith('Claude Code')) + 1}`, 'answer'), /已推送/);
});

test('飞书：没配置 CC_REPOS 时 /cc 给出提示', async () => {
  const config = testConfig();
  const feishu = new FakeFeishu();
  const provider = new ClaudeProvider({ client: fakeAnthropic([]), logger: silent });
  const cc = new ClaudeCodeBridge({ config, logger: silent, stateFile: '' });
  const bot = new AgentBot({ config, feishu, provider, tools: createToolRegistry({ config, feishu, github: null, logger: silent }), sessions: new SessionStore({ maxMessages: 0, ttlMs: 0 }), cc, logger: silent });
  await bot.start();
  await bot.onEvent(owner('/cc 开'));
  assert.match(texts(feishu).at(-1), /CC_REPOS/);
});

test('owner CC switches on the production 402, preserves recent context, and returns to Claude', async () => {
  let count = 0;
  let prompt;
  const { cc, spawn } = bridge((child, msg) => {
    if (msg.type !== 'user') return;
    prompt = msg.message.content;
    count++;
    child.emitLine(count === 2 ? result('API Error: 402 Insufficient balance', { is_error: true }) : result('primary'));
  });
  let now = 0;
  let seen;
  cc.quota = new QuotaSwitch({ label: 'Codex low', async runTurn(t) {
    seen = structuredClone(t.history);
    return { text: 'backup answer' };
  } }, { now: () => now });
  await cc.run({ text: 'first' });
  const r = await cc.run({ text: 'second' });
  assert.equal(r.provider, 'Codex low');
  assert.equal(seen[0].content, 'first');
  assert.equal(cc.running, false);
  await cc.run({ text: 'third' });
  assert.equal(seen.at(-1).content, 'backup answer');
  assert.equal(spawn.calls.length, 2);
  now += 900001;
  await cc.run({ text: 'fourth' });
  assert.match(prompt, /backup answer/);
  cc.newSession();
  assert.equal(cc.recent.size, 0);
});

test('CC does not replay a turn with tools, and a running fallback respects stop', async () => {
  const { cc } = bridge((child, msg) => {
    if (msg.type !== 'user') return;
    child.emitLine(toolUse('Edit', { file_path: 'file' }));
    child.emitLine(result('API Error: 402 Insufficient balance', { is_error: true }));
  });
  let calls = 0;
  cc.quota = new QuotaSwitch({ label: 'Codex', async runTurn({ signal }) {
    calls++;
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    signal.throwIfAborted();
  } });
  assert.match((await cc.run({ text: 'change' })).error, /未.*重跑/);
  assert.equal(calls, 0);
  const p = cc.run({ text: 'check' });
  assert.equal(cc.stop(), true);
  assert.equal((await p).stopped, true);
  assert.equal(cc.running, false);
});

test('valid Claude replies mentioning quota are not errors', async () => {
  const { cc } = bridge((child, msg) => {
    if (msg.type === 'user') child.emitLine(result('API Error: 402 Insufficient balance'));
  });
  cc.quota = new QuotaSwitch({});
  const out = await cc.run({ text: 'quote the error' });
  assert.equal(cc.quota.active, false);
  assert.match(out.text, /402/);
});
