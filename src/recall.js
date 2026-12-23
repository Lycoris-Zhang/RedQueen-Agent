import fs from 'node:fs';
import path from 'node:path';

const ID = /^om_[a-zA-Z0-9_-]{8,120}$/;
const LIMIT = 50;
const MAX_AGE = 366 * 86400_000;
const USAGE = '请回复目标消息发送 /撤回，或发 /撤回上一条、/撤回 3。私聊也可发 /撤回 消息链接。';
const LINK_HOSTS = new Set(['applink.feishu.cn', 'applink.larksuite.com']);
const LINK_PATHS = new Set(['/client/message/link/open', '/client/message/link', '/client/chat/open', '/client/message/open']);

class Refusal extends Error {}
function requireThat(condition, reason) {
  if (!condition) throw new Refusal(reason);
}

function explain(e) {
  if (e instanceof Refusal) return e.message;
  switch (Number(e?.code)) {
    case 230009: return '已超过飞书允许的撤回时限。';
    case 230002: return '我不在目标群里。';
    case 230011: return '消息已撤回或不可用。';
    case 230027:
    case 99991672: return '飞书未授权此操作，请检查应用消息权限。';
    default: return '飞书未确认结果，请查看原消息。' + (Number(e?.code) ? ' 错误码 ' + Number(e.code) : '');
  }
}

function linkId(value) {
  if (ID.test(value)) return value;
  let url;
  try { url = new URL(value); } catch { throw new Refusal(USAGE); }
  requireThat(url.protocol === 'https:' && !url.username && !url.password && !url.port &&
    LINK_HOSTS.has(url.hostname) && LINK_PATHS.has(url.pathname), '无法核实飞书消息链接，请引用原消息发送 /撤回。');
  const ids = ['message_id','messageId','openMessageId','open_message_id'].flatMap(k => url.searchParams.getAll(k));
  requireThat(ids.length === 1 && ID.test(ids[0]), '链接没有唯一可核实的消息 ID，请在原会话回复目标消息并 @我 /撤回。');
  return ids[0];
}

// Parse only the owner's direct command. Never parse quotes, captions or forwarded content.
export function recallText(message) {
  let content;
  try { content = JSON.parse(message.content); } catch { return ''; }
  let text = '';
  if (message.message_type === 'text') text = String(content?.text || '');
  if (message.message_type === 'post' && Array.isArray(content?.content)) {
    text = [content.title || '', ...content.content.flat().map(n => {
      if (n?.tag === 'at') return ' ';
      if (n?.tag === 'text') return n.text || '';
      if (n?.tag === 'a') return ' ' + (n.href || '?');
      return '?';
    })].join(' ');
  }
  text = text.replace(/@_user_\d+/g, ' ').trim().replace(/^／/, '/');
  return text.startsWith('/撤回') ? text : '';
}

function parse(text, message) {
  if (text === '/撤回') {
    requireThat(ID.test(message.parent_id), USAGE);
    return { id: message.parent_id };
  }
  if (/^\/撤回\s*上一条$/.test(text)) return { count: 1 };
  const arg = /^\/撤回\s+(\S+)$/.exec(text)?.[1];
  requireThat(arg, USAGE);
  if (/^\d+$/.test(arg)) {
    requireThat(/^[1-9]\d?$/.test(arg) && Number(arg) <= LIMIT, '一次可以撤回 1 到 50 条。');
    return { count: Number(arg) };
  }
  return { id: linkId(arg), link: true };
}

function own(item, appId) {
  return Boolean(appId && item?.sender?.sender_type === 'app' &&
    item.sender.id_type === 'app_id' && item.sender.id === appId);
}

// Store only delivery metadata. This also works in groups without group history access.
export class Recall {
  constructor(feishu, config, file, log) {
    this.api = feishu;
    this.config = config;
    this.file = file;
    this.log = log;
    this.queue = Promise.resolve();
    this.state = { sent: [], handled: {} };
    if (file && fs.existsSync(file)) {
      try {
        const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (saved.app === config.appId && Array.isArray(saved.sent) && saved.handled) this.state = saved;
      } catch { this.broken = true; log?.warn('撤回记录损坏，已暂停撤回'); }
    }
  }

  #save() {
    if (!this.file) return;
    requireThat(!this.broken, '撤回记录不可读，未执行。');
    const cutoff = Date.now() - MAX_AGE;
    this.state.sent = this.state.sent.filter(r => r.at >= cutoff).slice(-20000);
    this.state.handled = Object.fromEntries(Object.entries(this.state.handled).filter(([,at]) => at >= cutoff));
    this.state.app = this.config.appId;
    fs.mkdirSync(path.dirname(this.file), {recursive:true});
    fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.state), {mode:0o600});
    fs.renameSync(this.file + '.tmp', this.file);
  }

  track(data, notice = false) {
    if (!data?.chat_id || !ID.test(data.message_id) || this.broken) return;
    if (this.state.sent.some(r => r.id === data.message_id)) return;
    this.state.sent.push({chat:data.chat_id, id:data.message_id, at:Number(data.create_time) || Date.now(), notice});
    try { this.#save(); } catch { this.log?.warn('撤回索引写入失败'); }
  }

  // Return null for unrelated events. React before any agent, issue or approval handling.
  intercept(message, sender, bot) {
    const text = recallText(message);
    if (!text) return null;
    const c = this.config;
    if (!c.ownerOpenId || sender?.sender_type !== 'user' || sender.sender_id?.open_id !== c.ownerOpenId ||
        !message.chat_id || !['group','p2p'].includes(message.chat_type) ||
        (c.allowedChatIds?.length && !c.allowedChatIds.includes(message.chat_id))) return Promise.resolve();
    if (message.chat_type === 'group') {
      const mentions = message.mentions || [];
      if (!bot?.open_id || mentions.length !== 1 || mentions[0]?.id?.open_id !== bot.open_id) return Promise.resolve();
    }
    const task = this.queue.then(() => this.#handle(text, message));
    this.queue = task.catch(() => this.log?.warn('撤回结果私聊投递失败，请核查飞书连接'));
    return this.queue;
  }

  async #get(id) {
    const res = await this.api.request('GET', '/im/v1/messages/' + id, {timeoutMs:10000, retries:1});
    const items = res.data?.items;
    requireThat(items?.length === 1 && items[0].message_id === id, '无法唯一核实原消息。');
    return items[0];
  }

  async #recent(message, count) {
    const chat = message.chat_id;
    const end = Number(message.create_time);
    requireThat(Number.isSafeInteger(end) && end > 0, '缺少指令时间，请引用原消息。');
    const receipts = this.state.sent.filter(r => r.chat === chat && r.at <= end);
    const skip = new Set(receipts.filter(r => r.notice || r.recalled).map(r => r.id));
    const ids = new Set();
    let page;
    try {
      for (let i=0; i<10; i++) {
        const {data} = await this.api.request('GET', '/im/v1/messages', {timeoutMs:10000, retries:1, query:{
          container_id_type:'chat',container_id:chat,sort_type:'ByCreateTimeDesc',page_size:50,
          end_time:Math.floor(end/1000)+1,page_token:page,
        }});
        for (const m of data.items || []) {
          if (m.chat_id === chat && own(m,this.config.appId) && !m.deleted && ID.test(m.message_id) &&
              Number(m.create_time) <= end && !skip.has(m.message_id)) ids.add(m.message_id);
          if (ids.size === count) return [...ids];
        }
        if (!data.has_more || !data.page_token) break;
        page = data.page_token;
      }
    } catch (e) {
      if (![230027,99991672].includes(Number(e.code))) throw e;
      // A permission error is the only reason to fall back to local receipts.
      for (const r of receipts.reverse().sort((a,b)=>b.at-a.at)) {
        if (skip.has(r.id)) continue;
        const item = await this.#get(r.id);
        if (item.deleted) { r.recalled = true; continue; }
        if (item.chat_id === chat && own(item,this.config.appId)) ids.add(r.id);
        if (ids.size === count) return [...ids];
      }
    }
    throw new Refusal('只找到 ' + ids.size + ' 条可核实的本人消息，未执行。可改用引用撤回。');
  }

  async #handle(text, message) {
    const eventId = message.message_id;
    if (this.state.handled[eventId]) return;
    let done = 0;
    let response;
    try {
      requireThat(ID.test(eventId), '指令编号无效。');
      this.state.handled[eventId] = Date.now();
      this.#save();
      const {id, count, link} = parse(text,message);
      const ids = id ? [id] : await this.#recent(message,count);
      for (const target of ids) {
        const m = await this.#get(target);
        requireThat(own(m,this.config.appId), '这条消息不是我发送的，我只能撤回自己的消息。');
        requireThat(!m.deleted, '目标消息已经撤回。');
        requireThat(m.chat_id, '原会话不明。');
        if (m.chat_id !== message.chat_id) {
          requireThat(link && message.chat_type === 'p2p', '群内只能撤回本群消息，跨群请私聊发送消息链接。');
          const info = await this.api.request('GET','/im/v1/chats/' + encodeURIComponent(m.chat_id));
          requireThat(['group','topic'].includes(info.data?.chat_mode), '无法核实目标群聊。');
        }
        const res = await this.api.request('DELETE','/im/v1/messages/' + target,{retries:0,timeoutMs:15000});
        requireThat(res.code === 0, '飞书未确认撤回，请检查原消息。');
        done++;
        const record = this.state.sent.find(r => r.id === target);
        if (record) record.recalled = true;
        this.log?.info('管理员撤回自有消息 ' + target);
      }
      response = '已撤回 ' + done + ' 条消息。';
    } catch (e) {
      response = (done ? '已撤回 ' + done + ' 条，其余已停止。' : '') + explain(e);
      this.log?.warn('撤回请求未全部完成，已确认 ' + done + ' 条，' + explain(e));
    }
    try { this.#save(); } catch { this.log?.warn('撤回结果落盘失败'); }
    await this.api.sendMessage('open_id',this.config.ownerOpenId,{
      msgType:'text',content:{text:response},remember:false,recallNotice:true,uuid:eventId,
    });
  }
}
