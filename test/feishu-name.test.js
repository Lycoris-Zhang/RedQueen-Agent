import test from 'node:test';
import assert from 'node:assert/strict';
import { FeishuClient } from '../src/feishu.js';

// 只带群和群成员的假客户端，绕开真实 HTTP
function fakeClient(chats) {
  const f = Object.create(FeishuClient.prototype);
  f.log = { warn() {} };
  let listed = 0;
  f.listChats = async () => { listed += 1; return chats.map((c) => ({ chat_id: c.chat_id, name: c.name })); };
  f.listChatMembers = async (id) => chats.find((c) => c.chat_id === id)?.members || [];
  f.listed = () => listed;
  return f;
}

const chats = [
  { chat_id: 'oc_a', name: '协作群', members: [
    { open_id: 'ou_1', name: '成员甲' },
    { open_id: 'ou_2', name: '成员庚' },
    { open_id: 'ou_3', name: '成员庚乙' },
  ] },
  { chat_id: 'oc_b', name: '读书群', members: [
    { open_id: 'ou_4', name: '成员壬' },
    { open_id: 'ou_5', name: '成员壬' }, // 同一个人出现在两个群，按 open_id 去重
  ] },
];

test('按姓名找成员：唯一同名命中，并记住是哪个群', async () => {
  const f = fakeClient(chats);
  const r = await f.findMemberByName('成员甲');
  assert.equal(r.hit.open_id, 'ou_1');
  assert.equal(r.hit.name, '成员甲');
  assert.equal(r.hit.chat, '协作群');
});

test('按姓名找成员：全等优先于包含', async () => {
  const f = fakeClient(chats);
  const r = await f.findMemberByName('成员庚');
  assert.equal(r.hit.open_id, 'ou_2');
});

test('按姓名找成员：重名不猜，列出候选', async () => {
  const f = fakeClient([{ chat_id: 'oc_c', name: '大群', members: [
    { open_id: 'ou_6', name: '成员辛' },
    { open_id: 'ou_7', name: '成员辛' },
  ] }]);
  const r = await f.findMemberByName('成员辛');
  assert.equal(r.hit, undefined);
  assert.match(r.error, /多个人/);
  assert.equal(r.candidates.length, 2);
});

test('按姓名找成员：找不到时报错', async () => {
  const f = fakeClient(chats);
  const r = await f.findMemberByName('示例丙');
  assert.equal(r.hit, undefined);
  assert.match(r.error, /找不到/);
});

test('按姓名找成员：空名字直接报错', async () => {
  const f = fakeClient(chats);
  const r = await f.findMemberByName('  ');
  assert.match(r.error, /空的/);
});

test('按姓名找成员：群成员列表有缓存，连续查找只翻一次群', async () => {
  const f = fakeClient(chats);
  await f.findMemberByName('成员甲');
  await f.findMemberByName('成员庚');
  assert.equal(f.listed(), 1);
});

test('按姓名找成员：手机号之类的空白和全角差异也能对上', async () => {
  const f = fakeClient([{ chat_id: 'oc_d', name: '大群', members: [{ open_id: 'ou_8', name: 'Ａlice  Wang' }] }]);
  const r = await f.findMemberByName('alicewang');
  assert.equal(r.hit.open_id, 'ou_8');
});
