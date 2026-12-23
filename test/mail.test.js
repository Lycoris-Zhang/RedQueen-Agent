import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { MailReader, decodeHeader, extractCode, parseInternalDate, parseMessage } from '../src/mail.js';

const b64 = (s, enc = 'utf8') => Buffer.from(s, enc).toString('base64');

// 一封验证码邮件：标题是 GBK 编码词，正文是 base64 的 HTML
function codeMail(code, from = 'GreatRouter <noreply@greatrouter.example>') {
  return [
    `From: ${from}`,
    `Subject: =?utf-8?B?${b64('登录验证码')}?=`,
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="b1"',
    '',
    '--b1',
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    b64(`<p>您好，</p><p>您的验证码是：<b>${code}</b>，10 分钟内有效。</p><p>订单号 20261130</p>`),
    '--b1--',
    '',
  ].join('\r\n');
}

/**
 * 假的 IMAP 服务器：按标签回应 LOGIN / ID / EXAMINE / FETCH / UID FETCH / LOGOUT，并记下收到的命令。
 * mails：[{ uid, from, subject, date, raw }]，按序号排列。
 */
function fakeImap({ mails = [], password = '授权码', requireId = true } = {}) {
  const commands = [];
  const connect = () => {
    const sock = new EventEmitter();
    let idDone = false;
    const send = (s) => setImmediate(() => sock.emit('data', Buffer.from(s)));
    sock.destroy = () => {};
    sock.write = (data) => {
      const line = String(data).replace(/\r\n$/, '');
      const [tag, ...rest] = line.split(' ');
      const cmd = rest.join(' ');
      commands.push(cmd);
      if (/^LOGIN /.test(cmd)) {
        send(cmd.endsWith(`"${password}"`) ? `${tag} OK LOGIN completed\r\n` : `${tag} NO LOGIN Login error password error\r\n`);
      } else if (/^ID /.test(cmd)) {
        idDone = true;
        send(`* ID NIL\r\n${tag} OK ID completed\r\n`);
      } else if (/^EXAMINE INBOX/.test(cmd)) {
        if (requireId && !idDone) send(`${tag} NO EXAMINE Unsafe Login. Please contact support@example.test for help\r\n`);
        else send(`* ${mails.length} EXISTS\r\n* 0 RECENT\r\n${tag} OK [READ-ONLY] EXAMINE completed\r\n`);
      } else if (/^FETCH /.test(cmd)) {
        const [, a, b] = /^FETCH (\d+):(\d+)/.exec(cmd);
        let out = '';
        for (let i = Number(a); i <= Number(b); i++) {
          const m = mails[i - 1];
          const head = `From: ${m.from}\r\nSubject: ${m.subject}\r\n\r\n`;
          out += `* ${i} FETCH (UID ${m.uid} INTERNALDATE "${m.date}" RFC822.SIZE ${Buffer.byteLength(m.raw)} BODY[HEADER.FIELDS (FROM SUBJECT)] {${Buffer.byteLength(head)}}\r\n${head})\r\n`;
        }
        send(`${out}${tag} OK FETCH completed\r\n`);
      } else if (/^UID FETCH /.test(cmd)) {
        const uid = Number(/^UID FETCH (\d+)/.exec(cmd)[1]);
        const i = mails.findIndex((m) => m.uid === uid);
        const raw = mails[i].raw;
        send(`* ${i + 1} FETCH (UID ${uid} BODY[] {${Buffer.byteLength(raw)}}\r\n${raw})\r\n${tag} OK FETCH completed\r\n`);
      } else if (/^LOGOUT/.test(cmd)) {
        send(`* BYE\r\n${tag} OK LOGOUT completed\r\n`);
      } else {
        send(`${tag} BAD unknown\r\n`);
      }
    };
    send('* OK Coremail System IMap Server Ready\r\n');
    return sock;
  };
  return { connect, commands };
}

const mailConfig = { host: 'imap.example.test', port: 993, user: 'owner@example.test', password: '授权码' };

test('邮件头编码词和 IMAP 日期能解开', () => {
  assert.equal(decodeHeader(`=?gbk?B?${b64(Buffer.from([0xb5, 0xc7, 0xc2, 0xbc]).toString('latin1'), 'latin1')}?=`), '登录');
  assert.equal(decodeHeader('=?utf-8?Q?abc=E4=BD=A0_d?='), 'abc你 d');
  assert.equal(parseInternalDate('30-Nov-2026 10:00:00 +0800').toISOString(), '2026-11-30T02:00:00.000Z');
  assert.equal(parseInternalDate('乱写'), null);
});

test('多段邮件解出发件人、标题和 HTML 里的文字', () => {
  const m = parseMessage(codeMail('482913'));
  assert.match(m.from, /GreatRouter/);
  assert.equal(m.subject, '登录验证码');
  assert.match(m.text, /您的验证码是： 482913 /);
});

test('验证码：优先取「验证码」后面的数字，没有时只认唯一的 6 位数', () => {
  assert.equal(extractCode('登录验证码', '您的验证码是：482913，订单号 20261130'), '482913');
  assert.equal(extractCode('Your verification code is 7310'), '7310');
  assert.equal(extractCode('请输入 551204 完成登录'), '551204');
  assert.equal(extractCode('123456 或 654321'), null);
  assert.equal(extractCode('没有数字'), null);
});

test('等验证码：登录后先报身份再只读打开收件箱，只取 GreatRouter 的新信，不改已读', async () => {
  const mails = [
    { uid: 7, from: 'GreatRouter <noreply@greatrouter.example>', subject: 'old', date: '30-Nov-2026 08:00:00 +0800', raw: codeMail('111111') },
    { uid: 8, from: '同事 <someone@example.test>', subject: 'hi', date: '30-Nov-2026 10:00:30 +0800', raw: codeMail('222222', 'someone@example.test') },
    { uid: 9, from: 'GreatRouter <noreply@greatrouter.example>', subject: 'code', date: '30-Nov-2026 10:00:20 +0800', raw: codeMail('482913') },
  ];
  const imap = fakeImap({ mails });
  const reader = new MailReader({ mail: mailConfig, connect: imap.connect });
  const r = await reader.waitForCode({ from: /greatrouter/i, since: new Date('2026-11-30T02:00:00Z'), timeoutMs: 1000, intervalMs: 10 });
  assert.equal(r.code, '482913');
  assert.equal(r.uid, 9);
  const verbs = imap.commands.map((c) => c.split(' ')[0]);
  assert.deepEqual(verbs.slice(0, 3), ['LOGIN', 'ID', 'EXAMINE']);
  assert.ok(!imap.commands.some((c) => /^SELECT|STORE|EXPUNGE|COPY|MOVE/.test(c)), '不该有改动邮箱的命令');
  // 只取了 GreatRouter 新信的正文：旧信（8 点）和同事的信都没取
  const bodies = imap.commands.filter((c) => c.startsWith('UID FETCH'));
  assert.deepEqual(bodies, ['UID FETCH 9 (BODY.PEEK[])']);
  assert.equal(verbs.at(-1), 'LOGOUT');
});

test('没收到新信时按间隔重查，超时报错', async () => {
  const imap = fakeImap({ mails: [{ uid: 1, from: 'someone@example.test', subject: 'x', date: '30-Nov-2026 10:00:00 +0800', raw: codeMail('333333', 'someone@example.test') }] });
  const reader = new MailReader({ mail: mailConfig, connect: imap.connect });
  await assert.rejects(
    reader.waitForCode({ from: /greatrouter/i, since: new Date('2026-11-30T01:00:00Z'), timeoutMs: 80, intervalMs: 20 }),
    /没收到验证码邮件/,
  );
  assert.ok(imap.commands.filter((c) => c.startsWith('LOGIN')).length >= 2, '应该重查过');
});

test('授权码错误时报 LOGIN 失败，错误信息里不带授权码', async () => {
  const imap = fakeImap({ password: '另一个' });
  const reader = new MailReader({ mail: mailConfig, connect: imap.connect });
  const err = await reader.recent().catch((e) => e);
  assert.match(err.message, /^LOGIN 失败/);
  assert.ok(!err.message.includes('授权码'));
});

test('没配置邮箱时直接报错，不去连接', async () => {
  let connected = false;
  const reader = new MailReader({ mail: { host: 'imap.126.com' }, connect: () => { connected = true; } });
  assert.equal(reader.configured, false);
  await assert.rejects(reader.recent(), /MAIL_IMAP_USER/);
  assert.equal(connected, false);
});
