import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { RedemptionNotices, noticeText, parseMembers } from '../src/redemption-notices.js';

const UNIT_ID = '00000000-0000-0000-0000-0000000000aa';

function setup({ unit = null, peer = false } = {}) {
  const epoch = Date.parse('2026-12-01T19:00:00+08:00');
  const tracked = {
    rows: [], sent: [], replies: [], calls: [], fail: false, count: null,
    unit, unitFail: false,
    review: { status: 'running' }, reviewPost: { ok: true, id: 'review-1' }, clock: epoch,
  };
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'redemption-notices-')), 'notice.json');
  const options = {
    chatId: 'oc_test_hive',
    stateFile,
    clain: {
      enabled: true,
      async call(tool, args) {
        assert.equal(tool, 'read_view');
        if (args.view === 'cluster_quota') {
          if (tracked.unitFail) throw new Error('中台暂时不可用');
          assert.equal(args.filters.project_id, UNIT_ID);
          return JSON.stringify(tracked.unit ? [tracked.unit] : []);
        }
        assert.equal(args.view, 'compute_grant');
        return JSON.stringify({ rows: tracked.rows, count: tracked.count ?? tracked.rows.length });
      },
    },
    feishu: {
      async sendMessage(type, chatId, payload) {
        tracked.sent.push({ type, chatId, ...payload });
        if (tracked.fail) throw new Error('temporary message failure');
        return { message_id: 'synthetic-message' };
      },
      async replyMessage(messageId, payload) {
        tracked.replies.push({ messageId, ...payload });
        return { message_id: 'synthetic-reply' };
      },
    },
    logger: { info() {}, warn() {} },
    now: () => tracked.clock,
  };
  if (peer) {
    options.peer = { url: 'http://127.0.0.1:18787', token: 'peer-token' };
    options.fetchImpl = async (url, init) => {
      tracked.calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
      if (init.method === 'POST') return { ok: true, status: 200, json: async () => tracked.reviewPost };
      const r = tracked.review;
      if (r.status === 404) return { ok: false, status: 404, json: async () => ({ ok: false, error: '没有这个请求' }) };
      return { ok: true, status: 200, json: async () => ({ ok: true, ...r }) };
    };
  }
  return { tracked, build: () => new RedemptionNotices(options), epoch, stateFile };
}

function grant(id, boughtAt, projectId = UNIT_ID) {
  return {
    id: `00000000-0000-0000-0000-${String(id).padStart(12, '0')}`,
    project_id: projectId,
    project_code: 'P-90-01', project_name: '虚构研究单元', layer: 'paper', hours: '15', expires_on: '2027-01-26',
    bought_at: new Date(boughtAt).toISOString(), bought_by_name: '虚构人员',
  };
}

/** 中台的研究单元名单：甲、乙有核对过的集群账号，丙没有 */
function unitRow() {
  return {
    project_id: UNIT_ID, qos: 'unit_p_90_01', members: [
      { name: '甲', owner: true, cluster_user: 'alice' },
      { name: '乙', owner: false, cluster_user: 'bob' },
      { name: '丙', owner: false, cluster_user: null },
    ],
  };
}

test('只通报启用以来的兑换，重启后不重发，群里写明谁换的、哪个单元、多少卡时和到期日', async () => {
  const { tracked, build, epoch } = setup();
  const app = build();
  tracked.rows.push(grant(1, epoch - 60_000));
  assert.equal(await app.poll(), 0);
  tracked.rows.push(grant(2, epoch + 2000));
  const first = app.poll();
  assert.equal(app.poll(), first);
  assert.equal(await first, 1);
  assert.deepEqual(tracked.sent, [{
    type: 'chat_id',
    chatId: 'oc_test_hive',
    msgType: 'text',
    content: { text: 'GPU 卡时兑换｜虚构人员为研究单元 P-90-01 虚构研究单元 兑换了 15 卡时，有效至 2027-01-26（北京时间）。' },
    uuid: tracked.rows[1].id,
  }]);
  assert.equal(await build().poll(), 0);
  assert.equal(tracked.sent.length, 1);
});

test('通报写明研究单元里有谁、谁能用这个 QOS、谁还不能用，以及交作业时加的参数', async () => {
  const { tracked, build, epoch } = setup({ unit: unitRow() });
  tracked.rows.push(grant(5, epoch + 1000));
  assert.equal(await build().poll(), 1);
  const text = tracked.sent[0].content.text;
  assert.match(text, /研究单元成员 3 人：甲（负责人）、乙、丙/);
  assert.match(text, /按中台名单可用 unit_p_90_01（2 人）：甲（alice）、乙（bob）/);
  assert.match(text, /暂不能用（还没有核对过的集群账号）：丙/);
  assert.match(text, /交作业时加 --qos=unit_p_90_01/);
  assert.doesNotMatch(text, /复核结果/, '没配白皇后就不提复核');
});

test('读不到研究单元的成员名单时整轮重试，不发缺成员的通报', async () => {
  const { tracked, build, epoch } = setup({ unit: unitRow() });
  tracked.unitFail = true;
  tracked.rows.push(grant(6, epoch + 1000));
  await assert.rejects(build().poll(), /中台暂时不可用/);
  assert.equal(tracked.sent.length, 0);
  tracked.unitFail = false;
  assert.equal(await build().poll(), 1);
});

test('推送失败后保留兑换记录，并以同一消息标识重试', async () => {
  const { tracked, build, epoch } = setup();
  tracked.rows.push(grant(3, epoch + 1000));
  tracked.fail = true;
  await assert.rejects(build().poll(), /temporary message failure/);
  tracked.fail = false;
  assert.equal(await build().poll(), 1);
  assert.equal(tracked.sent[0].uuid, tracked.sent[1].uuid);
});

test('流水读取不完整时暂缓发送', async () => {
  const { tracked, build, epoch } = setup();
  tracked.rows.push(grant(4, epoch + 1000));
  tracked.count = 2;
  await assert.rejects(build().poll(), /未返回完整兑换流水/);
  assert.equal(tracked.sent.length, 0);
});

test('通报文案：缺名称时退回编号', () => {
  assert.equal(noticeText({ unit: 'P-90-01', hours: 5, expiry: '2027-01-26', unitName: '', buyer: '' }),
    'GPU 卡时兑换｜研究单元 P-90-01 兑换了 5 卡时，有效至 2027-01-26（北京时间）。');
  assert.match(noticeText({ unit: 'P-90-01', hours: 5, expiry: '2027-01-26', unitName: '甲', buyer: '乙' }), /乙为研究单元 P-90-01 甲 兑换了/);
});

test('成员名单：只认字母开头的集群用户名，其余当作还没核对', () => {
  assert.deepEqual(parseMembers([
    { name: ' 甲 ', owner: true, cluster_user: 'Alice' },
    { name: '乙', cluster_user: '没有空格' },
    { name: '丙', cluster_user: '' },
  ]), [
    { name: '甲', owner: true, user: 'alice' },
    { name: '乙', owner: false, user: '' },
    { name: '丙', owner: false, user: '' },
  ]);
  assert.deepEqual(parseMembers(null), []);
});

test('通报发出后交给白皇后复核，结果由她自己回复在通报下面', async () => {
  const { tracked, build, epoch, stateFile } = setup({ unit: unitRow(), peer: true });
  tracked.rows.push(grant(7, epoch + 1000));
  assert.equal(await build().poll(), 1);
  assert.match(tracked.sent[0].content.text, /白皇后落实后会在本条下回复集群侧的复核结果/);
  const post = tracked.calls.find((c) => c.method === 'POST');
  assert.equal(post.url, 'http://127.0.0.1:18787/peer/redemption-review');
  assert.deepEqual(post.body, {
    chat_id: 'oc_test_hive', message_id: 'synthetic-message', project_id: UNIT_ID,
    grant_id: tracked.rows[0].id, hours: 15, from: 'RedQueen',
  });
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).reviews[0].id, 'review-1');

  tracked.review = { status: 'done', passed: true, answer: '✅ 已生效' };
  assert.equal(await build().poll(), 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')).reviews, []);
});

test('复核出错就回复一声，不让通报静悄悄没下文', async () => {
  const { tracked, build, epoch } = setup({ unit: unitRow(), peer: true });
  tracked.rows.push(grant(8, epoch + 1000));
  await build().poll();
  tracked.review = { status: 'failed', error: 'ssh 连不上' };
  await build().poll();
  assert.equal(tracked.replies.length, 1);
  assert.equal(tracked.replies[0].messageId, 'synthetic-message');
  assert.match(tracked.replies[0].content.text, /白皇后复核出错：ssh 连不上/);
});

test('复核一直没结果：超过 20 分钟在通报下提醒一次', async () => {
  const { tracked, build, epoch } = setup({ unit: unitRow(), peer: true });
  tracked.rows.push(grant(9, epoch + 1000));
  await build().poll();
  tracked.clock = epoch + 21 * 60_000;
  await build().poll();
  assert.equal(tracked.replies.length, 1);
  assert.match(tracked.replies[0].content.text, /20 分钟内没有返回复核结果/);
  await build().poll();
  assert.equal(tracked.replies.length, 1, '提醒过就不再重复');
});

test('白皇后重启过（查不到复核编号）就重新交', async () => {
  const { tracked, build, epoch } = setup({ unit: unitRow(), peer: true });
  tracked.rows.push(grant(10, epoch + 1000));
  await build().poll();
  tracked.calls.length = 0;
  tracked.review = { status: 404 };
  await build().poll();
  assert.equal(tracked.calls.filter((c) => c.method === 'POST').length, 0, '这一轮只发现查不到');
  await build().poll();
  const post = tracked.calls.find((c) => c.method === 'POST');
  assert.ok(post, '下一轮重新提交复核');
  assert.equal(post.body.message_id, 'synthetic-message');
});
