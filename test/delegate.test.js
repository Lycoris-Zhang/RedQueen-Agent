import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DelegateAgent, inHours } from '../src/delegate.js';
import { IssueAgent } from '../src/issues.js';
import { askWhiteQueen, createToolRegistry } from '../src/tools.js';
import { loadConfig, parseHours } from '../src/config.js';
import { silent, testConfig } from './helpers.js';

// 测试数据一律虚构
const OWNER = 'ou_owner_fake';
const OWNER_NAME = '成员丁';
const BOT = 'cli_zhengze_fake';
const PEER = {
  WHITEQUEEN_URL: 'http://127.0.0.1:18787/',
  PEER_TOKEN: 'x'.repeat(32),
  PEER_CHAT_ID: 'oc_peer_fake',
};

function fakeFeishu({ failReply = false } = {}) {
  const feishu = {
    replies: [],
    dms: [],
    sent: [],
    replyText: async (id, text) => {
      if (failReply) throw new Error('机器人不在群里');
      feishu.replies.push({ id, text });
    },
    listChats: async () => [{ chat_id: 'oc_group_fake', name: '协助管理群' }],
    sendMessage: async (type, id, { content }) => {
      if (type === 'open_id') feishu.dms.push({ id, text: content.text });
      else feishu.sent.push({ type, id, text: content.text });
      return { message_id: `om_sent_${feishu.sent.length}` };
    },
  };
  return feishu;
}

/** 假模型：分析那一步（不给工具）返回 analysis，代回复那一步（带对话工具）返回 reply */
function fakeProvider({ analysis = '{"issues": [], "todos": []}', reply = '{"reply": "", "owner_todo": ""}' } = {}) {
  const provider = {
    delegateCalls: [],
    async runTurn(turn) {
      if (turn.tools.length === 0) return { text: analysis };
      provider.delegateCalls.push(turn);
      if (reply instanceof Error) throw reply;
      return { text: reply };
    },
  };
  return provider;
}

const fakeTools = { definitions: () => [{ name: 'clain_read_view' }], execute: async () => ({ content: '{}' }) };

function zhengzeMessage(text, { appId = BOT, id = 'om_zz_1' } = {}) {
  return {
    sender: { sender_id: { app_id: appId }, sender_type: 'app' },
    message: {
      message_id: id,
      create_time: String(Date.now()),
      chat_id: 'oc_group_fake',
      chat_type: 'group',
      message_type: 'text',
      content: JSON.stringify({ text }),
      mentions: [{ key: '@_user_1', id: { open_id: OWNER }, name: OWNER_NAME }],
    },
  };
}

function setup({ env = {}, provider, failReply = false } = {}) {
  const config = testConfig({ OWNER_OPEN_ID: OWNER, GITHUB_TOKEN: 'ghp_fake', GITHUB_REPO: 'lab/portal', DELEGATE_APP_IDS: BOT, ...env });
  const feishu = fakeFeishu({ failReply });
  const delegate = new DelegateAgent({ config, provider, tools: fakeTools, feishu, logger: silent });
  const github = { getIssue: async () => { throw new Error('不该读议题'); } };
  const agent = new IssueAgent({ config, github, provider, feishu, workspace: {}, delegate, logger: silent });
  return { config, feishu, delegate, agent };
}

test('代回复：正则 @ 你要办事 → 查完直接回复在那条消息下，再私聊你；模型和群里都看不到真实姓名', async () => {
  const provider = fakeProvider({
    analysis: JSON.stringify({ issues: [], todos: ['回复正则：课题预算填报进度'] }),
    reply: `{"reply": "课题预算 3 项已填 2 项，还差设备费一项。${OWNER_NAME}本周内补齐。", "owner_todo": "在中台「预算编制」页补设备费"}`,
  });
  const { agent, delegate, feishu } = setup({ provider });
  const msg = zhengzeMessage(`@_user_1 ${OWNER_NAME}，你负责的课题预算填报进度如何？`);
  await agent.inspectGroupMessage(msg);
  await delegate.idle();

  assert.equal(provider.delegateCalls.length, 1);
  const turn = provider.delegateCalls[0];
  assert.ok(!turn.input.includes(OWNER_NAME), '交给模型前替换成【主人】');
  assert.match(turn.input, /【主人】/);
  assert.match(turn.input, /回复正则：课题预算填报进度/);
  assert.equal(turn.tools.length, 1, '代回复能用对话工具');

  assert.equal(feishu.replies.length, 1);
  assert.equal(feishu.replies[0].id, msg.message.message_id);
  assert.match(feishu.replies[0].text, /^【RedQueen 代为回复】\n课题预算 3 项已填 2 项/);
  assert.ok(!feishu.replies[0].text.includes(OWNER_NAME), '模型补回来的名字也要换掉');
  assert.match(feishu.replies[0].text, /负责人本周内补齐/);

  assert.equal(feishu.dms.length, 1, '只私聊一次：不再另发一条「需要你处理」');
  assert.equal(feishu.dms[0].id, OWNER);
  assert.match(feishu.dms[0].text, /^我替你在「协助管理群」回复了正则：/);
  assert.match(feishu.dms[0].text, /【需要你处理】在中台「预算编制」页补设备费/);
  assert.ok(!feishu.dms[0].text.includes(OWNER_NAME));
});

test('代回复：不需要在群里回复时只私聊；模型出错或发不出去时把原文（和草稿）私聊给你', async () => {
  const todos = JSON.stringify({ issues: [], todos: ['确认下周值班安排'] });

  const quiet = setup({ provider: fakeProvider({ analysis: todos, reply: '{"reply": "", "owner_todo": "确认下周值班"}' }) });
  await quiet.agent.inspectGroupMessage(zhengzeMessage('@_user_1 下周值班表已发布'));
  await quiet.delegate.idle();
  assert.equal(quiet.feishu.replies.length, 0);
  assert.equal(quiet.feishu.dms.length, 1);
  assert.match(quiet.feishu.dms[0].text, /不需要在群里回复/);
  assert.match(quiet.feishu.dms[0].text, /【需要你处理】确认下周值班/);

  const broken = setup({ provider: fakeProvider({ analysis: todos, reply: new Error('网络断了') }) });
  await broken.agent.inspectGroupMessage(zhengzeMessage(`@_user_1 ${OWNER_NAME} 请确认值班`));
  await broken.delegate.idle();
  assert.equal(broken.feishu.replies.length, 0);
  assert.equal(broken.feishu.dms.length, 1);
  assert.match(broken.feishu.dms[0].text, /^【需要你处理】正则在「协助管理群」 @ 了你，我没能替你回复/);
  assert.match(broken.feishu.dms[0].text, /- 确认下周值班安排/);
  assert.ok(!broken.feishu.dms[0].text.includes(OWNER_NAME));

  const garbled = setup({ provider: fakeProvider({ analysis: todos, reply: '好的我来回复' }) });
  await garbled.agent.inspectGroupMessage(zhengzeMessage('@_user_1 请确认值班'));
  await garbled.delegate.idle();
  assert.match(garbled.feishu.dms[0].text, /没能替你回复（模型没有按格式输出）/);

  const unsent = setup({ provider: fakeProvider({ analysis: todos, reply: '{"reply": "已转告负责人确认。"}' }), failReply: true });
  await unsent.agent.inspectGroupMessage(zhengzeMessage('@_user_1 请确认值班'));
  await unsent.delegate.idle();
  assert.equal(unsent.feishu.dms.length, 1);
  assert.match(unsent.feishu.dms[0].text, /写好了回复但没能发出去（机器人不在群里）/);
  assert.match(unsent.feishu.dms[0].text, /拟回复：「已转告负责人确认。」/);
});

test('代回复只接 DELEGATE_APP_IDS 里的机器人：别人 @ 你照旧私聊提醒；没有待办或没配置时不代回复', async () => {
  const analysis = JSON.stringify({ issues: [], todos: ['回复对方'] });

  const other = setup({ provider: fakeProvider({ analysis, reply: '{"reply": "不该发"}' }) });
  await other.agent.inspectGroupMessage(zhengzeMessage('@_user_1 在吗', { appId: 'cli_other_agent' }));
  await other.delegate.idle();
  assert.equal(other.feishu.replies.length, 0);
  assert.equal(other.feishu.dms.length, 1);
  assert.match(other.feishu.dms[0].text, /^【需要你处理】群里有条消息 @ 了你/);

  const nothing = setup({ provider: fakeProvider({ reply: '{"reply": "不该发"}' }) });
  await nothing.agent.inspectGroupMessage(zhengzeMessage('@_user_1 收到，谢谢'));
  await nothing.delegate.idle();
  assert.equal(nothing.feishu.replies.length + nothing.feishu.dms.length, 0, '没有要你办的事就不打扰');

  const off = setup({ provider: fakeProvider({ analysis, reply: '{"reply": "不该发"}' }), env: { DELEGATE_APP_IDS: '' } });
  assert.equal(off.delegate.enabled, false);
  await off.agent.inspectGroupMessage(zhengzeMessage('@_user_1 在吗'));
  await off.delegate.idle();
  assert.equal(off.feishu.replies.length, 0);
  assert.match(off.feishu.dms[0].text, /^【需要你处理】群里有条消息 @ 了你/);
});

function memberMessage(text, { id = 'om_member_1', createTime = Date.now() } = {}) {
  const msg = zhengzeMessage(text, { id });
  msg.sender = { sender_id: { open_id: 'ou_member_fake' }, sender_type: 'user' };
  msg.message.create_time = String(createTime);
  return msg;
}

test('DELEGATE_EVERYONE：群成员和别的机器人 @ 你也代回复，私聊里说清是谁、在哪个群', async () => {
  const analysis = JSON.stringify({ issues: [], todos: ['回复对方：报销单进度'] });
  const env = { DELEGATE_EVERYONE: 'true', DELEGATE_APP_IDS: '' };

  const member = setup({ env, provider: fakeProvider({ analysis, reply: '{"reply": "报销单已在财务岗审核中。", "owner_todo": ""}' }) });
  assert.equal(member.delegate.enabled, true);
  await member.agent.inspectGroupMessage(memberMessage(`@_user_1 ${OWNER_NAME}，我的报销单到哪一步了？`));
  await member.delegate.idle();
  assert.equal(member.feishu.replies.length, 1);
  assert.match(member.feishu.replies[0].text, /^【RedQueen 代为回复】\n报销单已在财务岗审核中/);
  assert.match(member.feishu.dms[0].text, /^我替你在「协助管理群」回复了一位群成员：/);
  assert.ok(!member.feishu.dms[0].text.includes(OWNER_NAME));

  const provider = fakeProvider({ analysis, reply: '{"reply": "已转告负责人。", "owner_todo": "确认对方的问题"}' });
  const bot = setup({ env, provider });
  await bot.agent.inspectGroupMessage(zhengzeMessage('@_user_1 请确认', { appId: 'cli_other_agent' }));
  await bot.delegate.idle();
  assert.match(provider.delegateCalls[0].input, /一个机器人在「协助管理群」 @ 了【主人】/);
  assert.match(bot.feishu.dms[0].text, /^我替你在「协助管理群」回复了一个机器人：/);
});

/** 北京时间 hh:mm 对应的时刻 */
const beijing = (h, m) => Date.UTC(2026, 10, 29, h - 8, m);
const hhmm = (minute) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
/** 以现在（北京时间）为中心、或者错开现在的一段时间，格式同 OFF_HOURS */
function hoursAroundNow({ covering }) {
  const now = (Math.floor(Date.now() / 60_000) + 480) % 1440;
  const [from, to] = covering ? [now - 60, now + 60] : [now + 120, now + 180];
  return `${hhmm((from + 1440) % 1440)}-${hhmm(to % 1440)}`;
}

test('OFF_HOURS 解析和判断：北京时间，可以跨午夜', () => {
  const night = parseHours('23:00-09:30');
  assert.deepEqual(night, { start: 1380, end: 570, text: '23:00–09:30' });
  assert.equal(inHours(beijing(23, 0), night), true);
  assert.equal(inHours(beijing(2, 15), night), true);
  assert.equal(inHours(beijing(9, 29), night), true);
  assert.equal(inHours(beijing(9, 30), night), false);
  assert.equal(inHours(beijing(12, 0), night), false);
  assert.equal(inHours(beijing(22, 59), night), false);
  const lunch = parseHours('12:00～13:30');
  assert.equal(inHours(beijing(12, 30), lunch), true);
  assert.equal(inHours(beijing(13, 30), lunch), false);
  assert.equal(inHours(beijing(11, 0), lunch), false);
  assert.equal(parseHours(''), null);
  assert.equal(inHours(beijing(2, 0), null), false);

  const base = { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret' };
  assert.deepEqual(loadConfig({ ...base, OFF_HOURS: '23:00-09:30' }).errors, []);
  for (const bad of ['晚上', '25:00-09:00', '23:00-23:00', '23-9']) {
    assert.match(loadConfig({ ...base, OFF_HOURS: bad }).errors.join(), /OFF_HOURS 格式/, bad);
  }
});

test('非工作时间：任何人 @ 你要办事 → 不查，直接回「已通知」，私聊你；没有要办的事不打扰；工作时间照常代回复', async () => {
  const analysis = JSON.stringify({ issues: [], todos: [`${OWNER_NAME}审批 2 笔报销`] });
  const reply = '{"reply": "已查到 2 笔待审批。", "owner_todo": ""}';

  // 代回复关着也生效（「任何 @」）
  const nightProvider = fakeProvider({ analysis, reply });
  const night = setup({ env: { DELEGATE_APP_IDS: '', OFF_HOURS: hoursAroundNow({ covering: true }) }, provider: nightProvider });
  const msg = memberMessage(`@_user_1 ${OWNER_NAME}，报销麻烦批一下`);
  await night.agent.inspectGroupMessage(msg);
  await night.delegate.idle();
  assert.equal(nightProvider.delegateCalls.length, 0, '不调工具去查');
  assert.equal(night.feishu.replies.length, 1);
  assert.equal(night.feishu.replies[0].id, msg.message.message_id);
  assert.match(night.feishu.replies[0].text, /^【RedQueen 代为回复】已通知负责人。现在不在工作时间内（\d\d:\d\d–\d\d:\d\d），负责人上班后处理。$/);
  assert.equal(night.feishu.dms.length, 1);
  const dm = night.feishu.dms[0].text;
  assert.match(dm, /^【需要你处理】一位群成员在「协助管理群」 @ 了你。现在不在工作时间内/);
  assert.match(dm, /我已在群里回复「已通知负责人，上班后处理」/);
  assert.match(dm, /- 你审批 2 笔报销/);
  assert.ok(!dm.includes(OWNER_NAME) && !night.feishu.replies[0].text.includes(OWNER_NAME));

  const provider = fakeProvider({ analysis, reply });
  const busy = setup({ env: { OFF_HOURS: hoursAroundNow({ covering: true }) }, provider });
  await busy.agent.inspectGroupMessage(zhengzeMessage('@_user_1 请审批'));
  await busy.delegate.idle();
  assert.equal(provider.delegateCalls.length, 0, '正则也一样：不调工具去查');
  assert.match(busy.feishu.replies[0].text, /已通知负责人/);

  const unsent = setup({ env: { OFF_HOURS: hoursAroundNow({ covering: true }) }, provider: fakeProvider({ analysis }), failReply: true });
  await unsent.agent.inspectGroupMessage(memberMessage('@_user_1 请审批'));
  assert.match(unsent.feishu.dms[0].text, /我没能在群里回复（机器人不在群里）/);

  const thanks = setup({ env: { OFF_HOURS: hoursAroundNow({ covering: true }) }, provider: fakeProvider() });
  await thanks.agent.inspectGroupMessage(memberMessage('@_user_1 收到，谢谢'));
  assert.equal(thanks.feishu.replies.length + thanks.feishu.dms.length, 0);

  const dayProvider = fakeProvider({ analysis, reply });
  const day = setup({ env: { OFF_HOURS: hoursAroundNow({ covering: false }) }, provider: dayProvider });
  await day.agent.inspectGroupMessage(zhengzeMessage('@_user_1 请审批'));
  await day.delegate.idle();
  assert.equal(dayProvider.delegateCalls.length, 1, '工作时间照常查清楚再回复');
  assert.match(day.feishu.replies[0].text, /已查到 2 笔待审批/);
});

// ── 问白皇后 ──

function peerConfig(env = {}) {
  return testConfig({ ...PEER, ...env });
}

/** 假的白皇后：POST 返回编号，GET 依次返回脚本里的结果（对象 = JSON，数字 = HTTP 状态码） */
function fakeWhiteQueen(script, { post = { ok: true, id: 'req_1' } } = {}) {
  const calls = [];
  const respond = (status, body) => ({ ok: status < 400, status, json: async () => body });
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, auth: init.headers.authorization, body: init.body ? JSON.parse(init.body) : null });
    if (init.method === 'POST') return typeof post === 'number' ? respond(post, { ok: false, error: '拒绝' }) : respond(200, post);
    const step = script.length > 1 ? script.shift() : script[0];
    return typeof step === 'number' ? respond(step, { ok: false, error: `HTTP ${step}` }) : respond(200, step);
  };
  return { calls, fetchImpl };
}

const instant = async () => {};

test('问白皇后：问题先发进协作群，再交给她的本机端口，轮询到答复为止', async () => {
  const config = peerConfig();
  const feishu = fakeFeishu();
  const wq = fakeWhiteQueen([{ ok: true, status: 'running' }, 503, { ok: true, status: 'done', answer: 'gpu 分区 4 个节点空闲' }]);
  const r = await askWhiteQueen({ config, feishu, question: '查一下 gpu 分区空闲节点', log: silent, fetchImpl: wq.fetchImpl, sleep: instant });

  assert.deepEqual(r, { ok: true, answer: 'gpu 分区 4 个节点空闲', note: '白皇后的答复也已回复在协作群里' });
  assert.equal(feishu.sent.length, 1);
  assert.deepEqual(feishu.sent[0], { type: 'chat_id', id: 'oc_peer_fake', text: '【RedQueen → WhiteQueen】查一下 gpu 分区空闲节点' });
  assert.equal(wq.calls[0].url, 'http://127.0.0.1:18787/peer/ask', '结尾的斜杠去掉');
  assert.deepEqual(wq.calls[0].body, { chat_id: 'oc_peer_fake', message_id: 'om_sent_1', question: '查一下 gpu 分区空闲节点', from: 'RedQueen' });
  assert.ok(wq.calls.every((c) => c.auth === `Bearer ${PEER.PEER_TOKEN}`));
  assert.equal(wq.calls.at(-1).url, 'http://127.0.0.1:18787/peer/ask/req_1');
  assert.equal(wq.calls.length, 4, '中间一次 503 不放弃');
});

test('问白皇后：没接收、处理失败、重启后查不到、超时都返回错误而不是抛异常', async () => {
  const ask = (wq, env) => askWhiteQueen({ config: peerConfig(env), feishu: fakeFeishu(), question: 'q', log: silent, fetchImpl: wq.fetchImpl, sleep: instant });

  const refused = await ask(fakeWhiteQueen([], { post: 401 }));
  assert.equal(refused.ok, false);
  assert.match(refused.error, /白皇后没有接收：拒绝/);

  const failed = await ask(fakeWhiteQueen([{ ok: true, status: 'failed', error: '主人拒绝了命令' }]));
  assert.deepEqual(failed, { ok: false, error: '白皇后处理失败：主人拒绝了命令' });

  const lost = await ask(fakeWhiteQueen([404]));
  assert.match(lost.error, /查不到这个请求了/);

  const config = peerConfig();
  config.peer.timeoutMs = 30;
  const slow = fakeWhiteQueen([{ ok: true, status: 'running' }]);
  const timedOut = await askWhiteQueen({ config, feishu: fakeFeishu(), question: 'q', log: silent, fetchImpl: slow.fetchImpl, sleep: (ms) => new Promise((r) => setTimeout(r, 5)) });
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.error, /没有答复（可能在等主人审批集群命令）/);
});

test('ask_whitequeen 只在配好协作端口时注册；只给主人私聊和本人在 Hive 发起的查询', () => {
  const feishu = fakeFeishu();
  const names = (config, ctx) => createToolRegistry({ config, feishu, github: null, logger: silent }).definitions(ctx).map((d) => d.name);
  const config = peerConfig();
  assert.ok(names(config, { isOwner: true, chatType: 'p2p' }).includes('ask_whitequeen'));
  assert.ok(!names(config, { delegate: true, isOwner: true, chatType: 'group' }).includes('ask_whitequeen'));
  assert.ok(names(config, {isOwner:true,chatType:'group',chatId:config.peer.chatId}).includes('ask_whitequeen'));
  assert.ok(!names(config, { isOwner: true, chatType: 'group' }).includes('ask_whitequeen'));
  assert.ok(!names(config, { isOwner: false, chatType: 'p2p' }).includes('ask_whitequeen'));
  assert.ok(!names(testConfig(), { isOwner: true, chatType: 'p2p' }).includes('ask_whitequeen'), '没配置就不注册');
});

test('协作端口配置：只能是本机地址，令牌够长，群号是 oc_ 开头', () => {
  const base = { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret', ...PEER };
  assert.deepEqual(loadConfig(base).errors, []);
  assert.deepEqual(loadConfig({ ...base, WHITEQUEEN_URL: 'http://[::1]:18787' }).errors, []);
  assert.match(loadConfig({ ...base, WHITEQUEEN_URL: 'http://198.51.100.5:18787' }).errors.join(), /只能是本机地址/);
  assert.match(loadConfig({ ...base, PEER_TOKEN: 'short' }).errors.join(), /PEER_TOKEN/);
  assert.match(loadConfig({ ...base, PEER_CHAT_ID: '' }).errors.join(), /PEER_CHAT_ID/);
  assert.deepEqual(loadConfig({ FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret' }).errors, [], '不配就不检查');
});

test('Delegates cannot call the peer or fetch cluster details, even with a forged tool call',async()=>{
  const config=peerConfig();
  const calls=[];
  const tools=createToolRegistry({config,feishu:fakeFeishu(),github:null,logger:silent,
    clain:{enabled:true,call:async (...args)=>{calls.push(args);return JSON.stringify({rows:[{project_code:'P-01-01',qos:'unit_p_01_01',members:['PRIVATE']}]})}}});
  for(const chatId of ['external',config.peer.chatId]){
    const ctx={delegate:true,isOwner:true,chatType:'group',chatId};
    assert.ok((await tools.execute('ask_whitequeen',{question:'show qos'},ctx)).isError);
    assert.ok((await tools.execute('clain_read_view',{view:'cluster_quota'},ctx)).isError);
  }
  assert.equal(calls.length,0);
  assert.deepEqual(await tools.registeredUnit('P-01-01'),{code:'P-01-01',qos:'unit_p_01_01'});
  assert.equal(await tools.registeredUnit('P-02-02'),null);
});
test('External cluster questions do not invoke the model or disclose a custom name',async()=>{
  const provider=fakeProvider({analysis:JSON.stringify({issues:[],todos:['查 QOS']})});
  const {agent,delegate,feishu}=setup({provider});
  await agent.inspectGroupMessage(zhengzeMessage('@_user_1 '+OWNER_NAME+' 查询 QOS PRIVATE_TEST'));
  await delegate.idle();
  assert.equal(provider.delegateCalls.length,0);
  assert.match(feishu.replies[0].text,/管理员/);
  assert.doesNotMatch(feishu.replies[0].text,/PRIVATE_TEST/);
});
