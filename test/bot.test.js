import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AgentBot } from '../src/bot.js';
import { Contacts } from '../src/contacts.js';
import { SessionStore } from '../src/sessions.js';
import { createToolRegistry } from '../src/tools.js';
import { ClaudeProvider } from '../src/providers/claude.js';
import { FakeFeishu, fakeAnthropic, feishuEvent, silent, testConfig } from './helpers.js';

function setup({ script = [], env = {}, feishuOptions, contacts = null } = {}) {
  const config = testConfig(env);
  const feishu = new FakeFeishu(feishuOptions);
  const client = fakeAnthropic(script);
  const provider = new ClaudeProvider({ client, logger: silent });
  const tools = createToolRegistry({ config, feishu, github: null, logger: silent });
  const sessions = new SessionStore({ maxMessages: 0, ttlMs: 0 });
  const bot = new AgentBot({ config, feishu, provider, tools, sessions, contacts, logger: silent });
  return { bot, feishu, client, sessions, config };
}

const textOf = (reply) => reply.text ?? '';

test('私聊：流式卡片回复，并写入会话历史', async () => {
  const { bot, feishu, client, sessions } = setup({
    script: [{ content: [{ type: 'text', text: '我是 RedQueen，负责维护中台。' }], stop_reason: 'end_turn' }],
  });
  await bot.start();
  await bot.onEvent(feishuEvent('你是谁'));

  assert.equal(feishu.cards.length, 1);
  assert.equal(feishu.cards[0].header.template, 'red');
  assert.equal(feishu.cards[0].config.streaming_mode, true);
  assert.equal(feishu.replies[0].msgType, 'interactive');
  assert.equal(feishu.last('card_1', 'answer'), '我是 RedQueen，负责维护中台。');
  assert.deepEqual(feishu.settings.at(-1).settings, { config: { streaming_mode: false } });

  // system prompt 来自 prompts/system.md
  assert.match(client.calls[0].params.system, /RedQueen（红皇后）/);
  assert.deepEqual(sessions.history('oc_chat'), [
    { role: 'user', content: '你是谁' },
    { role: 'assistant', content: '我是 RedQueen，负责维护中台。' },
  ]);
});

test('第二轮带上前一轮的历史', async () => {
  const { bot, client } = setup({
    script: [
      { content: [{ type: 'text', text: 'A1' }], stop_reason: 'end_turn' },
      { content: [{ type: 'text', text: 'A2' }], stop_reason: 'end_turn' },
    ],
  });
  await bot.onEvent(feishuEvent('Q1'));
  await bot.onEvent(feishuEvent('Q2'));
  assert.deepEqual(client.calls[1].params.messages, [
    { role: 'user', content: 'Q1' }, { role: 'assistant', content: 'A1' }, { role: 'user', content: 'Q2' },
  ]);
});

test('工具调用时状态行显示动作', async () => {
  const { bot, feishu } = setup({
    script: [
      { content: [{ type: 'tool_use', id: 't1', name: 'get_current_time', input: {} }], stop_reason: 'tool_use' },
      { content: [{ type: 'text', text: '现在是下午。' }], stop_reason: 'end_turn' },
    ],
  });
  await bot.onEvent(feishuEvent('几点了'));
  const statuses = feishu.updates.filter((u) => u.elementId === 'status').map((u) => u.content);
  assert.ok(statuses.some((s) => s.includes('查看时间')), statuses.join('|'));
  assert.equal(feishu.last('card_1', 'answer'), '现在是下午。');
});

test('群聊：没有 @ 机器人时不响应，@ 了才响应', async () => {
  const { bot, feishu } = setup({ script: [{ content: [{ type: 'text', text: '在' }], stop_reason: 'end_turn' }] });
  await bot.start();
  await bot.onEvent(feishuEvent('大家好', { chatType: 'group' }));
  assert.equal(feishu.replies.length, 0);
  await bot.onEvent(feishuEvent('@_user_1 在吗', {
    chatType: 'group', mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'RedQueen' }],
  }));
  assert.equal(feishu.cards.length, 1);
});

test('同一条消息重复推送只处理一次', async () => {
  const { bot, client } = setup({ script: [{ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }] });
  const event = feishuEvent('hi');
  await bot.onEvent(event);
  await bot.onEvent(event);
  assert.equal(client.calls.length, 1);
});

test('/帮助 和 /模型 不调用模型', async () => {
  const { bot, feishu, client } = setup();
  await bot.onEvent(feishuEvent('/帮助'));
  await bot.onEvent(feishuEvent('／模型'));
  assert.equal(client.calls.length, 0);
  assert.match(JSON.stringify(feishu.cards[0]), /\/new/);
  assert.match(textOf(feishu.replies.at(-1)), /claude-sonnet-5-5（high）/);
});

test('/new 清空上下文', async () => {
  const { bot, feishu, sessions } = setup({ script: [{ content: [{ type: 'text', text: 'A' }], stop_reason: 'end_turn' }] });
  await bot.onEvent(feishuEvent('Q'));
  assert.equal(sessions.history('oc_chat').length, 2);
  await bot.onEvent(feishuEvent('/new'));
  assert.equal(sessions.history('oc_chat').length, 0);
  assert.match(textOf(feishu.replies.at(-1)), /已清空上下文（2 条）/);
});

test('/服务 只有管理员能用', async () => {
  const { bot, feishu } = setup();
  await bot.onEvent(feishuEvent('/服务', { user: 'ou_someone' }));
  assert.match(textOf(feishu.replies.at(-1)), /仅管理员可用/);
  await bot.onEvent(feishuEvent('/服务', { user: 'ou_owner' }));
  assert.match(JSON.stringify(feishu.cards.at(-1)), /运行时长/);
});

test('未知命令直接提示，不丢给模型', async () => {
  const { bot, feishu, client } = setup();
  await bot.onEvent(feishuEvent('/帮主'));
  assert.equal(client.calls.length, 0);
  assert.match(textOf(feishu.replies.at(-1)), /没有这个命令/);
});

test('非文本消息给出提示', async () => {
  const { bot, feishu } = setup();
  await bot.onEvent(feishuEvent('', { messageType: 'image' }));
  assert.match(textOf(feishu.replies.at(-1)), /只理解文本消息/);
});

test('限流：超过每分钟上限后只提示一次，管理员豁免', async () => {
  const replies = Array.from({ length: 4 }, () => ({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }));
  const { bot, feishu, client } = setup({ script: replies, env: { RATE_LIMIT_PER_MINUTE: '2' } });
  for (let i = 0; i < 4; i += 1) await bot.onEvent(feishuEvent(`q${i}`, { user: 'ou_spam' }));
  assert.equal(client.calls.length, 2);
  assert.equal(feishu.replies.filter((r) => /发得太快了/.test(textOf(r))).length, 1);

  for (let i = 0; i < 2; i += 1) await bot.onEvent(feishuEvent(`o${i}`, { user: 'ou_owner', chatId: 'oc_owner' }));
  assert.equal(client.calls.length, 4);
});

test('模型报错时把原因写进卡片', async () => {
  const { bot, feishu } = setup({ script: [new Error('a'), new Error('b'), new Error('后端挂了')] });
  await bot.onEvent(feishuEvent('hi'));
  assert.match(feishu.last('card_1', 'answer'), /后端挂了/);
});

test('卡片接口不可用时降级为文本回复', async () => {
  const { bot, feishu } = setup({
    script: [{ content: [{ type: 'text', text: '降级也能看到' }], stop_reason: 'end_turn' }],
    feishuOptions: { failCards: true },
  });
  await bot.onEvent(feishuEvent('hi'));
  assert.match(textOf(feishu.replies.at(-1)), /降级也能看到/);
});

test('红皇后主动私聊主人的消息进上下文：主人回一句「1.是」时模型看得到问的是什么', async () => {
  const { bot, client, sessions } = setup({
    script: [{ content: [{ type: 'text', text: '好，继续。' }], stop_reason: 'end_turn' }],
  });
  // 会话是空的：先放 user 占位，历史以 user 开头
  sessions.appendOutbound('oc_chat', '【需要你处理】有人要求删除 clain QOS。\n1. 确认是你要的吗？\n2. 有无替代？\n3. 何时执行？');
  assert.equal(sessions.history('oc_chat')[0].role, 'user');
  assert.equal(sessions.history('oc_chat')[1].role, 'assistant');
  // 再来一条主动消息：并进上一条 assistant，不出现连续同角色
  sessions.appendOutbound('oc_chat', 'GreatRouter 登录令牌失效了，已自动重新登录。');
  assert.deepEqual(sessions.history('oc_chat').map((m) => m.role), ['user', 'assistant']);

  await bot.onEvent(feishuEvent('1.是\n2.没有替代\n3.立刻执行'));
  const sent = client.calls[0].params.messages;
  assert.equal(sent[0].role, 'user');
  assert.match(sent[1].content, /【红皇后主动发给你的消息】[\s\S]*删除 clain QOS[\s\S]*GreatRouter 登录令牌失效/);
  assert.equal(sent.at(-1).content, '1.是\n2.没有替代\n3.立刻执行');
  assert.deepEqual(sent.map((m) => m.role), ['user', 'assistant', 'user']);
});

test('主动消息过长会截断；空消息不记', () => {
  const sessions = new SessionStore({ maxMessages: 0, ttlMs: 0 });
  sessions.appendOutbound('k', '   ');
  assert.deepEqual(sessions.history('k'), []);
  sessions.appendOutbound('k', 'x'.repeat(5000), { max: 100 });
  assert.match(sessions.history('k')[1].content, /…（后面略）$/);
  assert.ok(sessions.history('k')[1].content.length < 200);
});

test('历史里记下这一轮调用过哪些工具', async () => {
  const { bot, sessions } = setup({
    script: [
      { content: [{ type: 'tool_use', id: 't1', name: 'get_current_time', input: {} }], stop_reason: 'tool_use' },
      { content: [{ type: 'text', text: '现在是下午。' }], stop_reason: 'end_turn' },
    ],
  });
  await bot.onEvent(feishuEvent('几点了'));
  assert.match(sessions.history('oc_chat')[1].content, /^现在是下午。\n\n\[系统记录：这一轮调用了工具\]\n· get_current_time \{\} → .*"ok":true/);
});

test('用飞书「回复」引用了某条消息：被引用那条的内容一起交给模型，也记进历史', async () => {
  const { bot, client, feishu, sessions } = setup({
    script: [{ content: [{ type: 'text', text: '好，立刻执行。' }], stop_reason: 'end_turn' }],
  });
  feishu.messages.set('om_dm', { messageId:'om_dm',chatId:'oc_chat',messageType: 'text', content: JSON.stringify({ text: '我替你回复了一位群成员：「删掉某个 QOS」。需要你确认：1. 是你要的吗？2. 有无替代？3. 何时执行？' }), sender: { sender_type: 'app', id_type:'app_id',id:'cli_test' } });
  await bot.onEvent(feishuEvent('1.是 2.没有替代 3.立刻执行', { parentId: 'om_dm' }));
  const sent = client.calls[0].params.messages.at(-1).content;
  assert.match(sent, /^【引用来源 红皇后，.*】\n"我替你回复了一位群成员/);
  assert.match(sent, /【回复内容】\n1\.是 2\.没有替代 3\.立刻执行$/);
  assert.match(sessions.history('oc_chat')[0].content, /删掉某个 QOS/);
});

test('引用的是卡片、或读不到被引用的消息：不挡住正常回复', async () => {
  const { bot, client, feishu } = setup({
    script: [
      { content: [{ type: 'text', text: 'A1' }], stop_reason: 'end_turn' },
      { content: [{ type: 'text', text: 'A2' }], stop_reason: 'end_turn' },
    ],
  });
  feishu.messages.set('om_card', { messageId:'om_card',chatId:'oc_chat',messageType: 'interactive', content: '{}', sender: { sender_type: 'app', id_type:'app_id',id:'cli_test' } });
  await bot.onEvent(feishuEvent('这个呢', { parentId: 'om_card' }));
  assert.match(client.calls[0].params.messages.at(-1).content, /看不到内容[\s\S]*【回复内容】\n这个呢/);
  feishu.getMessage = async () => { throw new Error('没权限'); };
  await bot.onEvent(feishuEvent('再来', { parentId: 'om_gone' }));
  assert.match(client.calls[1].params.messages.at(-1).content, /引用不可读[\s\S]+【回复内容】\n再来$/);
});

test('私聊命令：默认对所有人开放、默认不回；禁止、恢复、回复都能生效', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rq-dm-'));
  const contacts = new Contacts({ stateFile: path.join(dir, 'contacts.json') });
  const { bot, feishu } = setup({ contacts });
  feishu.findMemberByName = async (name) => ({ hit: { open_id: 'ou_x', name, chat: '示例群' } });
  await bot.start();

  await bot.onEvent(feishuEvent('/私聊', { user: 'ou_owner' }));
  assert.match(textOf(feishu.replies.at(-1)), /主动私聊：默认对所有人开放；已禁止：（无）/);
  assert.equal(contacts.canDm('成员甲'), true, '默认就能私聊');

  await bot.onEvent(feishuEvent('/私聊 禁止 成员甲', { user: 'ou_owner' }));
  assert.equal(contacts.canDm('成员甲'), false);
  assert.match(textOf(feishu.replies.at(-1)), /已禁止私聊：成员甲/);

  await bot.onEvent(feishuEvent('/私聊 恢复 成员甲', { user: 'ou_owner' }));
  assert.equal(contacts.canDm('成员甲'), true);
  assert.match(textOf(feishu.replies.at(-1)), /已恢复主动私聊：成员甲/);

  await bot.onEvent(feishuEvent('/私聊 回复 成员甲', { user: 'ou_owner' }));
  assert.equal(contacts.canReply('ou_x'), true);
  assert.match(textOf(feishu.replies.at(-1)), /已允许回复私聊：成员甲/);

  await bot.onEvent(feishuEvent('/私聊 禁止 成员甲', { user: 'ou_owner' }));
  assert.equal(contacts.canDm('成员甲'), false);
  assert.equal(contacts.canReply('ou_x'), false, '禁止时连回复一起取消');
});

test('别人私聊：默认不回，也不调模型', async () => {
  const contacts = new Contacts({ stateFile: '' });
  const { bot, feishu, client } = setup({ contacts });
  await bot.start();
  const before = feishu.replies.length;
  await bot.onEvent(feishuEvent('你好', { user: 'ou_stranger' }));
  assert.equal(feishu.replies.length, before);
  assert.equal(client.calls.length, 0);
});

test('名单里允许回复的人私聊：照常回答', async () => {
  const contacts = new Contacts({ stateFile: '' });
  contacts.allow('reply', 'ou_stranger', '成员庚');
  const { bot, feishu } = setup({
    contacts,
    script: [{ content: [{ type: 'text', text: '收到。' }], stop_reason: 'end_turn' }],
  });
  await bot.start();
  await bot.onEvent(feishuEvent('你好', { user: 'ou_stranger' }));
  assert.equal(feishu.cards.length, 1);
});

test('only owner DMs can change the shared model', async () => {
  const { bot } = setup({});
  const changes = [];
  bot.provider.quota = { select: mode => changes.push(mode) };
  await bot.start();
  await bot.onEvent(feishuEvent('/模型 codex'));
  await bot.onEvent(feishuEvent('/模型 claude', { chatType: 'group', user: 'ou_owner' }));
  await bot.onEvent(feishuEvent('/模型 auto', { user: 'ou_owner' }));
  assert.deepEqual(changes, ['auto']);
});

test('A different bot cannot be mistaken for the current app even with a similar name',async()=>{
  const {bot,client,feishu}=setup({script:[{content:[{type:'text',text:'OK'}],stop_reason:'end_turn'}]});
  feishu.messages.set('om_other',{messageId:'om_other',chatId:'oc_chat',messageType:'text',content:JSON.stringify({text:'你好'}),
    sender:{id_type:'app_id',id:'cli_another',sender_type:'app',name:'RedQueen'}});
  await bot.onEvent(feishuEvent('谁发的',{parentId:'om_other'}));
  assert.match(client.calls[0].params.messages.at(-1).content,/引用来源 其他机器人/);
});

import {Continuity} from '../src/continuity.js';
test('Owner memory stays out of chat history and lost replies need verification',async()=>{
  const {bot,client,config,feishu,sessions}=setup({
    script:[{content:[{type:'text',text:'处理完毕'}],stop_reason:'end_turn'}],
  });
  const work=bot.work=new Continuity({config,api:feishu});
  work.apply('记住','测试偏好=只看摘要');
  feishu.createCard=feishu.replyText=async()=>{throw Error('offline')};
  await bot.onEvent(feishuEvent('查看状态',{user:'ou_owner'}));
  assert.match(JSON.stringify(client.calls[0].params.messages),/只看摘要/);
  assert.doesNotMatch(JSON.stringify(sessions.history('oc_chat')),/只看摘要/);
  assert.match(work.apply('待办',''),/回复未送达/);
});

test('长回答拆成多张卡片发完，不截断', async () => {
  const long = Array.from({ length: 400 }, (_, i) => `第 ${i + 1} 行：这是一段比较长的内容，用来撑满卡片容量。`).join('\n');
  const { bot, feishu, sessions } = setup({
    script: [{ content: [{ type: 'text', text: long }], stop_reason: 'end_turn' }],
  });
  await bot.onEvent(feishuEvent('写长一点'));

  assert.ok(feishu.cards.length >= 2, '应该拆成多张卡片');
  const first = feishu.last('card_1', 'answer');
  assert.doesNotMatch(first, /已截断/);
  assert.match(first, /接下一条/);
  // 每一行都能在某张卡片里找到
  const all = feishu.cards.map((c, i) => (i === 0 ? first : c.body.elements.map((e) => e.content).join('\n'))).join('\n');
  for (const n of [1, 200, 400]) assert.ok(all.includes(`第 ${n} 行：`), `第 ${n} 行丢了`);
  // 历史里存的是完整回答
  assert.equal(sessions.history('oc_chat').at(-1).content, long);
});
