import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Contacts } from '../src/contacts.js';

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rq-contacts-')), 'contacts.json');

test('私聊设置：默认能主动私聊任何人，但别人私聊不回复', () => {
  const c = new Contacts({ stateFile: tmpFile() });
  assert.equal(c.canDm('成员甲'), true);
  assert.equal(c.canDm('从没见过的名字'), true);
  assert.equal(c.canReply('ou_x'), false);
  assert.deepEqual(c.list(), { blocked: [], reply: [] });
});

test('私聊设置：禁止后不再主动私聊，恢复后又能', () => {
  const c = new Contacts({ stateFile: tmpFile() });
  c.deny('成员甲');
  assert.equal(c.canDm('成员甲'), false);
  assert.equal(c.canDm('成员庚'), true);
  assert.equal(c.unblock('成员甲'), 1);
  assert.equal(c.canDm('成员甲'), true);
  assert.equal(c.unblock('成员甲'), 0, '本来就没禁止');
});

test('私聊设置：允许回复按 open_id 命中，不影响主动私聊', () => {
  const c = new Contacts({ stateFile: tmpFile() });
  c.allow('reply', 'ou_2', '成员庚');
  assert.equal(c.canReply('ou_2'), true);
  assert.equal(c.canReply('ou_1'), false);
  assert.equal(c.canDm('成员庚'), true);
  assert.deepEqual(c.list(), { blocked: [], reply: [{ open_id: 'ou_2', name: '成员庚' }] });
});

test('私聊设置：禁止时连回复一起取消，按姓名或编号都能禁止', () => {
  const c = new Contacts({ stateFile: tmpFile() });
  c.allow('reply', 'ou_1', '成员甲');
  c.deny('ou_1');
  assert.equal(c.canReply('ou_1'), false);
  assert.equal(c.canDm('成员甲'), false);
  c.deny('成员庚');
  assert.equal(c.canDm('成员庚'), false);
});

test('私聊设置：允许主动私聊（kind=dm）就是取消禁止', () => {
  const c = new Contacts({ stateFile: tmpFile() });
  c.deny('成员甲');
  c.allow('dm', 'ou_1', '成员甲');
  assert.equal(c.canDm('成员甲'), true);
});

test('私聊设置：落盘后重新加载还在', () => {
  const file = tmpFile();
  const a = new Contacts({ stateFile: file });
  a.deny('成员甲');
  a.allow('reply', 'ou_1', '成员甲');
  const b = new Contacts({ stateFile: file });
  assert.equal(b.canDm('成员甲'), false);
  assert.equal(b.canReply('ou_1'), true);
});

test('私聊设置：旧版 dm 允许名单不再生效，读入时忽略', () => {
  const file = tmpFile();
  fs.writeFileSync(file, JSON.stringify({ dm: { ou_9: '成员甲' }, reply: {} }));
  const c = new Contacts({ stateFile: file });
  assert.equal(c.canDm('成员甲'), true, '默认放开，不做限制');
  assert.equal(c.canDm('成员庚'), true);
  assert.deepEqual(c.list(), { blocked: [], reply: [] });
});

test('私聊设置：文件坏了按默认处理，不抛错', () => {
  const file = tmpFile();
  fs.writeFileSync(file, '{坏的');
  const c = new Contacts({ stateFile: file });
  assert.equal(c.canDm('成员甲'), true);
  assert.equal(c.canReply('ou_x'), false);
});

test('私聊设置：空白名字不能命中，防止空串当成人', () => {
  const c = new Contacts({ stateFile: tmpFile() });
  assert.equal(c.canDm(''), false);
  assert.equal(c.canDm('   '), false);
  assert.equal(c.canReply(''), false);
});
