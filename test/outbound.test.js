import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FeishuClient } from '../src/feishu.js';

/** 不联网的 FeishuClient：request 换成假的，只看 sendMessage 的钩子 */
function client(data = { message_id: 'om_1', chat_id: 'oc_dm' }) {
  const c = new FeishuClient({ appId: 'cli_test', appSecret: 'x' });
  c.request = async () => ({ data });
  return c;
}

test('sendMessage 发成功后调 onSent，带上对方和返回的 chat_id；remember:false 原样传给钩子', async () => {
  const c = client();
  const seen = [];
  c.onSent = (x) => seen.push(x);
  await c.sendMessage('open_id', 'ou_owner', { msgType: 'text', content: { text: '你好' } });
  await c.sendMessage('open_id', 'ou_owner', { msgType: 'text', content: { text: '带 key' }, remember: false });
  assert.equal(seen[0].receiveId, 'ou_owner');
  assert.equal(seen[0].data.chat_id, 'oc_dm');
  assert.equal(seen[0].remember, true);
  assert.equal(seen[1].remember, false);
});

test('onSent 抛错不影响发消息', async () => {
  const c = client();
  c.onSent = () => { throw new Error('钩子坏了'); };
  const r = await c.sendMessage('open_id', 'ou_owner', { msgType: 'text', content: { text: 'x' } });
  assert.equal(r.message_id, 'om_1');
});
