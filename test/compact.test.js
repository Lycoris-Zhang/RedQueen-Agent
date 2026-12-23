import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentBot } from '../src/bot.js';
import { SessionStore } from '../src/sessions.js';
import { createToolRegistry } from '../src/tools.js';
import { ClaudeProvider } from '../src/providers/claude.js';
import { SUMMARY_PREFIX, SUMMARY_SYSTEM, compactSession, hasSummary, splitForCompact } from '../src/compact.js';
import { FakeFeishu, fakeAnthropic, feishuEvent, silent, testConfig } from './helpers.js';

const turn = (i, size = 20) => [
  { role: 'user', content: `问题${i} ${'问'.repeat(size)}` },
  { role: 'assistant', content: `回答${i} ${'答'.repeat(size)}` },
];
const fill = (sessions, key, n, size) => { for (let i = 1; i <= n; i += 1) sessions.appendTurn(key, turn(i, size)); };
const say = (text) => ({ content: [{ type: 'text', text }], stop_reason: 'end_turn' });

test('切分：最近的留着、以 user 开头；太短不切', () => {
  const ms = [...turn(1), ...turn(2), ...turn(3)];
  const { head, tail } = splitForCompact(ms, { keepTokens: 60 });
  assert.equal(tail[0].role, 'user');
  assert.equal(head.length + tail.length, 6);
  assert.ok(head.length >= 2 && tail.length >= 2);
  assert.equal(splitForCompact(turn(1), { keepTokens: 5000 }).head.length, 0);
  // 只有一轮、又很长：没有可压缩的
  const odd = [{ role: 'user', content: 'a'.repeat(400) }, { role: 'assistant', content: 'b'.repeat(400) }];
  assert.deepEqual(splitForCompact(odd, { keepTokens: 10 }).head, []);
});

test('压缩：较早的换成摘要，最近的原样保留；摘要请求里有旧对话和重点；再压缩时旧摘要并进去', async () => {
  const sessions = new SessionStore({ maxMessages: 0, ttlMs: 0 });
  fill(sessions, 'k', 6, 200);
  const asked = [];
  const provider = { async runTurn(args) { asked.push(args); return { text: `摘要${asked.length}：已定 A，待办 B` }; } };
  const r = await compactSession({ provider, sessions, key: 'k', keepTokens: 500, focus: '集群令牌' });
  assert.equal(r.ok, true);
  assert.equal(asked[0].system, SUMMARY_SYSTEM);
  assert.match(asked[0].input, /集群令牌/);
  assert.match(asked[0].input, /对方：问题1/);
  assert.deepEqual(asked[0].tools, []);
  const h = sessions.history('k');
  assert.ok(hasSummary(h));
  assert.equal(h[0].content, `${SUMMARY_PREFIX}\n摘要1：已定 A，待办 B`);
  assert.deepEqual(h.map((m) => m.role).slice(0, 3), ['user', 'assistant', 'user']);
  assert.match(h.at(-1).content, /^回答6/, '最近一轮原样在');
  assert.ok(r.after < r.before);

  fill(sessions, 'k', 4, 200);
  await compactSession({ provider, sessions, key: 'k', keepTokens: 500 });
  assert.match(asked[1].input, /此前对话的摘要[\s\S]*摘要1/, '旧摘要进了新摘要的材料');
  assert.match(sessions.history('k')[0].content, /摘要2/);
});

test('压缩失败或对话太短：不动历史；压缩期间收到的新消息不丢', async () => {
  const sessions = new SessionStore({ maxMessages: 0, ttlMs: 0 });
  sessions.appendTurn('k', turn(1));
  const never = { async runTurn() { throw new Error('不该被调用'); } };
  assert.equal((await compactSession({ provider: never, sessions, key: 'k', keepTokens: 5000 })).ok, false);

  fill(sessions, 'k', 5, 200);
  const before = JSON.stringify(sessions.history('k'));
  const empty = { async runTurn() { return { text: '  ' }; } };
  const r = await compactSession({ provider: empty, sessions, key: 'k', keepTokens: 300 });
  assert.equal(r.ok, false);
  assert.equal(JSON.stringify(sessions.history('k')), before);

  // 压缩进行中又来了红皇后主动发的消息
  const slow = { async runTurn() { sessions.appendOutbound('k', '令牌失效了，已自动重新登录'); return { text: '摘要' }; } };
  const ok = await compactSession({ provider: slow, sessions, key: 'k', keepTokens: 300 });
  assert.equal(ok.ok, true);
  assert.match(sessions.history('k').at(-1).content, /令牌失效了/);
});

function setup(script, env = {}) {
  const config = testConfig(env);
  const feishu = new FakeFeishu();
  const client = fakeAnthropic(script);
  const provider = new ClaudeProvider({ client, logger: silent });
  const tools = createToolRegistry({ config, feishu, github: null, logger: silent });
  const sessions = new SessionStore({ maxMessages: 0, ttlMs: 0 });
  const bot = new AgentBot({ config, feishu, provider, tools, sessions, logger: silent });
  return { bot, feishu, client, sessions };
}
const replyText = (feishu) => feishu.replies.at(-1).text ?? '';

test('/压缩：手动压缩，/上下文 显示占用；/new 仍是整个清掉', async () => {
  const { bot, feishu, client, sessions } = setup([say('摘要：用户在排查令牌放哪里')], { CONTEXT_BUDGET_TOKENS: '2000' });
  fill(sessions, 'oc_chat', 8, 300);
  await bot.onEvent(feishuEvent('/上下文'));
  assert.match(replyText(feishu), /16 条消息，约 \d+ token（预算 2000，占 \d+%）/);
  await bot.onEvent(feishuEvent('/压缩 令牌'));
  assert.match(replyText(feishu), /已压缩：把较早的 \d+ 条消息写成摘要，最近 \d+ 条原样保留/);
  assert.match(client.calls[0].params.messages[0].content, /特别注意保留这方面的内容：令牌/);
  assert.ok(hasSummary(sessions.history('oc_chat')));
  await bot.onEvent(feishuEvent('/上下文'));
  assert.match(replyText(feishu), /开头是一份压缩过的摘要/);
  await bot.onEvent(feishuEvent('/new'));
  assert.deepEqual(sessions.history('oc_chat'), []);
  await bot.onEvent(feishuEvent('/压缩'));
  assert.match(replyText(feishu), /没有压缩：对话还很短/);
});

test('自动压缩：历史超过预算的 80% 时先压缩再回答；回答带着摘要', async () => {
  const { bot, client, sessions, feishu } = setup([say('摘要：已定 A'), say('好的，接着说。')], { CONTEXT_BUDGET_TOKENS: '2000', CONTEXT_COMPACT_PERCENT: '80' });
  fill(sessions, 'oc_chat', 8, 300); // 约 4800 token，远超 2000
  await bot.onEvent(feishuEvent('接着上面说'));
  assert.equal(client.calls.length, 2);
  assert.equal(client.calls[0].params.system, SUMMARY_SYSTEM);
  const answerMsgs = client.calls[1].params.messages;
  assert.ok(answerMsgs[0].content.startsWith(`${SUMMARY_PREFIX}\n摘要：已定 A`));
  assert.equal(answerMsgs.at(-1).content, '接着上面说');
  assert.ok(feishu.updates.some((u) => u.elementId === 'status' && u.content.includes('压缩')));
});

test('自动压缩失败时不挡回答：退回从最老的丢', async () => {
  // 摘要请求拿到空回复（压缩失败），回答请求照常
  const { bot, feishu, sessions } = setup([say('  '), say('回答')], { CONTEXT_BUDGET_TOKENS: '2000', CONTEXT_COMPACT_PERCENT: '80' });
  fill(sessions, 'oc_chat', 8, 300);
  await bot.onEvent(feishuEvent('继续'));
  assert.equal(feishu.last('card_1', 'answer'), '回答');
  assert.ok(!hasSummary(sessions.history('oc_chat')), '压缩失败不留半截摘要');
});

test('CONTEXT_COMPACT_PERCENT=0 不自动压缩', async () => {
  const { bot, client, sessions } = setup([say('回答')], { CONTEXT_BUDGET_TOKENS: '2000', CONTEXT_COMPACT_PERCENT: '0' });
  fill(sessions, 'oc_chat', 8, 300);
  await bot.onEvent(feishuEvent('继续'));
  assert.equal(client.calls.length, 1);
  assert.notEqual(client.calls[0].params.system, SUMMARY_SYSTEM);
});
