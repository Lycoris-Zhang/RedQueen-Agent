import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createToolRegistry, sendToChat } from '../src/tools.js';
import { silent, testConfig } from './helpers.js';

/** 假飞书：两个群，各有几个成员；记下发出的消息 */
function fakeFeishu() {
  const sent = [];
  return {
    sent,
    async listChats() {
      return [
        { chat_id: 'oc_a1', name: '课题组日常' },
        { chat_id: 'oc_b2', name: '器械岗协作群' },
        { chat_id: 'oc_c3', name: '器械岗采购群' },
      ];
    },
    async listChatMembers(chatId) {
      if (chatId === 'oc_a1') return [
        { open_id: 'ou_zs', name: '张三' },
        { open_id: 'ou_zsf', name: '张三丰' },
        { open_id: 'ou_ls', name: '李四' },
      ];
      return [{ open_id: 'ou_ww', name: '王五' }];
    },
    async sendMessage(type, id, payload) {
      sent.push({ type, id, ...payload });
      return { message_id: `om_${sent.length}` };
    },
  };
}

test('发到群里并 @ 人：正文里的 @名字 换成真正的 @，没写进正文的放开头', async () => {
  const feishu = fakeFeishu();
  const r = await sendToChat({ feishu, chat: '日常', text: '@李四 周五前把报销单交了', mentions: ['李四', '张三'] });
  assert.equal(r.ok, true);
  assert.equal(r.chat, '课题组日常');
  assert.deepEqual(r.mentioned, ['李四', '张三']);
  assert.equal(feishu.sent[0].id, 'oc_a1');
  assert.equal(feishu.sent[0].content.text, '<at user_id="ou_zs">张三</at> <at user_id="ou_ls">李四</at> 周五前把报销单交了');
});

test('名字全等优先：「张三」不会被当成和「张三丰」重名', async () => {
  const feishu = fakeFeishu();
  const r = await sendToChat({ feishu, chat: 'oc_a1', text: '收到请回复', mentions: ['@张三'] });
  assert.equal(r.ok, true);
  assert.match(feishu.sent[0].content.text, /ou_zs"/);
});

test('@所有人', async () => {
  const feishu = fakeFeishu();
  await sendToChat({ feishu, chat: '协作群', text: '明天停电', mentions: ['所有人'] });
  assert.equal(feishu.sent[0].content.text, '<at user_id="all">所有人</at> 明天停电');
});

test('群名有歧义、人找不到、不在群里：都不发，说清原因', async () => {
  const feishu = fakeFeishu();
  const ambiguous = await sendToChat({ feishu, chat: '器械岗', text: 'x' });
  assert.equal(ambiguous.ok, false);
  assert.deepEqual(ambiguous.candidates, ['器械岗协作群', '器械岗采购群']);
  const nobody = await sendToChat({ feishu, chat: '日常', text: 'x', mentions: ['赵六'] });
  assert.match(nobody.error, /找不到群「课题组日常」里的人「赵六」/);
  const vague = await sendToChat({ feishu, chat: '日常', text: 'x', mentions: ['张'] });
  assert.deepEqual(vague.candidates, ['张三', '张三丰']);
  const outside = await sendToChat({ feishu, chat: 'oc_zz9', text: 'x' });
  assert.match(outside.error, /不在这个群里/);
  assert.equal(feishu.sent.length, 0);
});

test('发消息的工具只给主人私聊：群聊、代回复、别人私聊都看不到，也调不动', async () => {
  const feishu = fakeFeishu();
  const tools = createToolRegistry({ config: testConfig(), feishu, github: null, logger: silent });
  const names = (ctx) => tools.definitions(ctx).map((d) => d.name);
  assert.ok(names({ isOwner: true, chatType: 'p2p' }).includes('feishu_send_message'));
  assert.ok(names({ isOwner: true, chatType: 'p2p' }).includes('feishu_list_chats'));
  for (const ctx of [{ isOwner: true, chatType: 'group' }, { delegate: true, isOwner: true, chatType: 'group' }, { isOwner: false, chatType: 'p2p' }]) {
    assert.ok(!names(ctx).includes('feishu_send_message'), JSON.stringify(ctx));
    const r = await tools.execute('feishu_send_message', { chat: '日常', text: 'x' }, ctx);
    assert.equal(r.isError, true);
  }
  assert.equal(feishu.sent.length, 0);
  const ok = await tools.execute('feishu_send_message', { chat: '日常', text: '开会', mentions: ['李四'] }, { isOwner: true, chatType: 'p2p' });
  assert.equal(ok.isError, false);
  assert.equal(feishu.sent.length, 1);
});
