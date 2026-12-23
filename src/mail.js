/**
 * 收信：用 IMAP 从主人的邮箱里取验证码邮件（GreatRouter 用邮箱验证码登录，见 greatrouter 相关模块）。
 *
 * 只读，而且只看需要的：
 * - 收件箱用 EXAMINE 打开（只读），取信用 BODY.PEEK，不改已读状态、不移动、不删信；
 * - 每次只取最近几封的发件人和标题，正文只在发件人对得上时才取；别的邮件的内容不读、不进日志。
 *
 * 网易邮箱（126 / 163）的两个坑：
 * - 登录后要先发 ID 命令表明客户端身份，否则打开收件箱会报「Unsafe Login」；
 * - 服务器端按关键词搜索不可靠，所以不用 SEARCH，直接按序号取最后几封在本地筛。
 *
 * 每次查信新开一条连接，查完就退出：验证码一天也用不了几次，不值得维持长连接。
 * IMAP 直连邮箱服务器（tls.connect 不走 HTTPS_PROXY），国内邮箱本来也不需要代理。
 */
import tls from 'node:tls';

export class ImapError extends Error {}

const quote = (s) => '"' + String(s).replace(/[\\"]/g, (c) => '\\' + c) + '"';
const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };

/** IMAP 的 INTERNALDATE（如 30-Nov-2026 10:00:00 +0800）转成 Date；认不出时返回 null。 */
export function parseInternalDate(s) {
  const m = /(\d{1,2})-([A-Z][a-z]{2})-(\d{4}) (\d\d):(\d\d):(\d\d) ([+-])(\d\d)(\d\d)/.exec(String(s || ''));
  if (!m || !(m[2] in MONTHS)) return null;
  const offset = (m[7] === '-' ? -1 : 1) * (Number(m[8]) * 60 + Number(m[9]));
  return new Date(Date.UTC(+m[3], MONTHS[m[2]], +m[1], +m[4], +m[5], +m[6]) - offset * 60_000);
}

/** 一条 IMAP 连接：发命令、按标签收齐响应。字面量（{n} 后跟 n 个字节）原样保留成 Buffer。 */
export class ImapConnection {
  #socket = null;
  #buf = Buffer.alloc(0);
  #need = 0;                       // 正在读的字面量还差多少字节
  #cur = { text: '', literals: [] }; // 正在拼的一条响应
  #untagged = [];
  #waiter = null;                  // { tag, resolve, reject }
  #seq = 0;
  #closed = false;

  constructor({ host, port = 993, connect = tls.connect, timeoutMs = 20_000 }) {
    this.host = host;
    this.port = port;
    this.connectFn = connect;
    this.timeoutMs = timeoutMs;
  }

  /** 连上服务器，等到问候语。 */
  open() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.close(); reject(new ImapError(`连接 ${this.host}:${this.port} 超时`)); }, this.timeoutMs);
      this.#waiter = {
        tag: '*',
        resolve: (r) => { clearTimeout(timer); resolve(r); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      };
      try {
        this.#socket = this.connectFn({ host: this.host, port: this.port, servername: this.host });
      } catch (e) {
        clearTimeout(timer);
        reject(new ImapError(`连接 ${this.host}:${this.port} 失败：${e.message}`));
        return;
      }
      this.#socket.on('data', (chunk) => this.#feed(chunk));
      this.#socket.on('error', (e) => this.#fail(new ImapError(`和 ${this.host} 的连接出错：${e.message}`)));
      this.#socket.on('close', () => this.#fail(new ImapError(`${this.host} 断开了连接`)));
    });
  }

  /**
   * 发一条命令，返回 { text, untagged }。text 是带标签的结束行，untagged 是期间收到的 * 开头的响应。
   * label 用在出错信息里（LOGIN 的命令行带授权码，出错时只写 label）。
   */
  command(cmd, { label } = {}) {
    if (this.#closed) return Promise.reject(new ImapError(`${this.host} 的连接已关闭`));
    const tag = `R${++this.#seq}`;
    const name = label || cmd.split(' ')[0];
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.close(); reject(new ImapError(`${name} 超时`)); }, this.timeoutMs);
      this.#untagged = [];
      this.#waiter = {
        tag,
        resolve: (r) => {
          clearTimeout(timer);
          if (/^OK\b/i.test(r.status)) resolve(r);
          else reject(new ImapError(`${name} 失败：${r.status}`));
        },
        reject: (e) => { clearTimeout(timer); reject(e); },
      };
      this.#socket.write(`${tag} ${cmd}\r\n`);
    });
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    try { this.#socket?.destroy(); } catch { /* 已经断了 */ }
  }

  #fail(err) {
    this.#closed = true;
    const w = this.#waiter;
    this.#waiter = null;
    w?.reject(err);
  }

  #feed(chunk) {
    this.#buf = this.#buf.length ? Buffer.concat([this.#buf, chunk]) : chunk;
    for (;;) {
      if (this.#need > 0) {
        if (this.#buf.length < this.#need) return;
        this.#cur.literals.push(this.#buf.subarray(0, this.#need));
        this.#buf = this.#buf.subarray(this.#need);
        this.#need = 0;
        continue;
      }
      const end = this.#buf.indexOf('\r\n');
      if (end < 0) return;
      const line = this.#buf.subarray(0, end).toString('utf8');
      this.#buf = this.#buf.subarray(end + 2);
      this.#cur.text += line;
      const lit = /\{(\d+)\}$/.exec(line);
      if (lit) {
        this.#need = Number(lit[1]);
        if (this.#need > 0) continue;
      }
      const resp = this.#cur;
      this.#cur = { text: '', literals: [] };
      this.#onResponse(resp);
    }
  }

  #onResponse(resp) {
    const w = this.#waiter;
    if (resp.text.startsWith('* ')) {
      if (w?.tag === '*') {
        // 问候语
        this.#waiter = null;
        if (/^\* (OK|PREAUTH)\b/i.test(resp.text)) w.resolve({ text: resp.text, untagged: [] });
        else w.reject(new ImapError(`${this.host} 拒绝连接：${resp.text.slice(2, 200)}`));
        return;
      }
      this.#untagged.push(resp);
      return;
    }
    if (w && resp.text.startsWith(w.tag + ' ')) {
      this.#waiter = null;
      w.resolve({ status: resp.text.slice(w.tag.length + 1), text: resp.text, untagged: this.#untagged });
    }
    // 其余（+ 续行等）用不到，忽略
  }
}

// ---------- 邮件解析 ----------

function decodeBytes(buf, charset) {
  const label = String(charset || 'utf-8').trim().toLowerCase().replace(/^"|"$/g, '');
  for (const l of [label, 'gb18030', 'utf-8']) {
    try { return new TextDecoder(l).decode(buf); } catch { /* 换下一个 */ }
  }
  return buf.toString('latin1');
}

function decodeQuotedPrintable(s, { header = false } = {}) {
  const src = header ? s.replace(/_/g, ' ') : s.replace(/=\r?\n/g, '');
  const bytes = [];
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '=' && /^[0-9A-Fa-f]{2}$/.test(src.slice(i + 1, i + 3))) {
      bytes.push(parseInt(src.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(...Buffer.from(c, 'latin1'));
    }
  }
  return Buffer.from(bytes);
}

/** 解码邮件头里的 RFC 2047 编码词（=?gbk?B?...?=）。 */
export function decodeHeader(value) {
  return String(value || '')
    .replace(/\?=\s+=\?/g, '?==?')
    .replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_, cs, enc, text) =>
      decodeBytes(enc.toUpperCase() === 'B' ? Buffer.from(text, 'base64') : decodeQuotedPrintable(text, { header: true }), cs));
}

function splitHead(buf) {
  let i = buf.indexOf('\r\n\r\n');
  let sep = 4;
  if (i < 0) { i = buf.indexOf('\n\n'); sep = 2; }
  if (i < 0) return { head: buf.toString('latin1'), body: Buffer.alloc(0) };
  return { head: buf.subarray(0, i).toString('latin1'), body: buf.subarray(i + sep) };
}

/** 邮件头文本 → 小写键的对象（折行已展开，值未解码）。 */
export function parseHeaders(text) {
  const out = {};
  for (const line of String(text).replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const m = /^([!-9;-~]+):\s*(.*)$/.exec(line);
    if (m) out[m[1].toLowerCase()] ??= m[2];
  }
  return out;
}

function param(value, name) {
  const m = new RegExp(`(?:^|;)\\s*${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'i').exec(value || '');
  return m ? (m[1] ?? m[2]) : '';
}

function htmlToText(html) {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/gi, '&')
    .replace(/[ \t]+/g, ' ');
}

function collectText(buf, depth = 0) {
  const { head, body } = splitHead(buf);
  const h = parseHeaders(head);
  const type = (h['content-type'] || 'text/plain').toLowerCase();
  if (type.startsWith('multipart/') && depth < 5) {
    const boundary = param(h['content-type'], 'boundary');
    if (!boundary) return [];
    const raw = body.toString('latin1');
    const parts = raw.split('--' + boundary).slice(1);
    const out = [];
    for (const p of parts) {
      if (p.startsWith('--')) break;
      out.push(...collectText(Buffer.from(p.replace(/^\r?\n/, ''), 'latin1'), depth + 1));
    }
    return out;
  }
  if (!type.startsWith('text/')) return [];
  const cte = (h['content-transfer-encoding'] || '').trim().toLowerCase();
  let bytes = body;
  if (cte === 'base64') bytes = Buffer.from(body.toString('latin1').replace(/\s+/g, ''), 'base64');
  else if (cte === 'quoted-printable') bytes = decodeQuotedPrintable(body.toString('latin1'));
  const text = decodeBytes(bytes, param(h['content-type'], 'charset'));
  return [type.startsWith('text/html') ? htmlToText(text) : text];
}

/** 原始邮件 → { from, subject, text }。text 是纯文本和 HTML 转出的文字拼在一起。 */
export function parseMessage(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8');
  const h = parseHeaders(splitHead(buf).head);
  return { from: decodeHeader(h.from), subject: decodeHeader(h.subject), text: collectText(buf).join('\n') };
}

/** 从验证码邮件里找出验证码：先找「验证码 / code」后面的 4–8 位数字，找不到时用正文里唯一的 6 位数。 */
export function extractCode(...texts) {
  const text = texts.filter(Boolean).join('\n');
  const near = /(?:验证码|校验码|动态码|登录码|verification code|code)[^0-9]{0,40}?(?<![0-9])([0-9]{4,8})(?![0-9])/i.exec(text);
  if (near) return near[1];
  const six = [...new Set(text.match(/(?<![0-9#.])[0-9]{6}(?![0-9])/g) || [])];
  return six.length === 1 ? six[0] : null;
}

// ---------- 对外：查最近的信、等验证码 ----------

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason ?? new Error('已取消')); }, { once: true });
});

export class MailReader {
  /** mail：config.mail，即 { host, port, user, password }。 */
  constructor({ mail, logger, connect = tls.connect, timeoutMs = 20_000 }) {
    this.mail = mail || {};
    this.logger = logger;
    this.connectFn = connect;
    this.timeoutMs = timeoutMs;
  }

  get configured() {
    return Boolean(this.mail.host && this.mail.user && this.mail.password);
  }

  async #session(fn) {
    if (!this.configured) throw new ImapError('没有配置收信邮箱（MAIL_IMAP_USER / MAIL_IMAP_PASSWORD）');
    const c = new ImapConnection({ host: this.mail.host, port: this.mail.port, connect: this.connectFn, timeoutMs: this.timeoutMs });
    await c.open();
    try {
      await c.command(`LOGIN ${quote(this.mail.user)} ${quote(this.mail.password)}`, { label: 'LOGIN' });
      // 网易要求先报客户端身份；别家不认 ID 也不要紧
      await c.command('ID ("name" "RedQueen" "version" "1.0" "vendor" "CLAIN")').catch(() => {});
      const box = await c.command('EXAMINE INBOX');
      const exists = Number(box.untagged.map((r) => /^\* (\d+) EXISTS/i.exec(r.text)?.[1]).find(Boolean) || 0);
      return await fn(c, exists);
    } finally {
      await c.command('LOGOUT').catch(() => {});
      c.close();
    }
  }

  /** 最近 limit 封信的信封：[{ uid, date, from, subject, size }]，新的在前。不取正文。 */
  async recent({ limit = 10 } = {}) {
    return this.#session((c, exists) => this.#envelopes(c, exists, limit));
  }

  async #envelopes(c, exists, limit) {
    if (!exists) return [];
    const from = Math.max(1, exists - limit + 1);
    const r = await c.command(`FETCH ${from}:${exists} (UID INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER.FIELDS (FROM SUBJECT)])`, { label: 'FETCH' });
    const out = [];
    for (const resp of r.untagged) {
      if (!/^\* \d+ FETCH/i.test(resp.text)) continue;
      const h = parseHeaders(resp.literals.map((b) => b.toString('latin1')).join(''));
      out.push({
        uid: Number(/UID (\d+)/i.exec(resp.text)?.[1] || 0),
        date: parseInternalDate(/INTERNALDATE "([^"]+)"/i.exec(resp.text)?.[1]),
        size: Number(/RFC822\.SIZE (\d+)/i.exec(resp.text)?.[1] || 0),
        from: decodeHeader(h.from),
        subject: decodeHeader(h.subject),
      });
    }
    return out.filter((e) => e.uid).sort((a, b) => b.uid - a.uid);
  }

  /**
   * 等一封发件人对得上、收到时间不早于 since 的验证码邮件，返回 { code, subject, date, uid }。
   * from：匹配发件人的正则。since 往前放宽一分钟，容忍两边时钟差。超时抛错。
   */
  async waitForCode({ from, since = new Date(), timeoutMs = 180_000, intervalMs = 10_000, limit = 10, signal } = {}) {
    const deadline = Date.now() + timeoutMs;
    const after = since.getTime() - 60_000;
    for (let round = 1; ; round++) {
      const found = await this.#session(async (c, exists) => {
        const list = (await this.#envelopes(c, exists, limit))
          .filter((e) => from.test(e.from) && (!e.date || e.date.getTime() >= after) && e.size < 2_000_000);
        for (const e of list) {
          const r = await c.command(`UID FETCH ${e.uid} (BODY.PEEK[])`, { label: 'FETCH' });
          const raw = r.untagged.find((x) => x.literals.length)?.literals[0];
          if (!raw) continue;
          const msg = parseMessage(raw);
          const code = extractCode(msg.subject, msg.text);
          if (code) return { code, subject: msg.subject, date: e.date, uid: e.uid };
          this.logger?.warn('验证码邮件里没找到验证码', { uid: e.uid, subject: msg.subject });
        }
        return null;
      });
      if (found) return found;
      if (Date.now() + intervalMs > deadline) throw new ImapError(`等了 ${Math.round(timeoutMs / 1000)} 秒没收到验证码邮件（查了 ${round} 次）`);
      await sleep(intervalMs, signal);
    }
  }
}
