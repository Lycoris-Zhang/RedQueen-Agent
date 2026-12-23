import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Recall } from '../src/recall.js';
import { AgentBot } from '../src/bot.js';
import { FeishuClient } from '../src/feishu.js';

const config = {appId:'cli_demo', ownerOpenId:'ou_admin'};
const me = {open_id:'ou_demo'};
const sender = {sender_type:'user',sender_id:{open_id:'ou_admin'}};
const now = Date.now();
const msgId = n => 'om_example_' + n;
const msg = (n, extra={}) => ({message_id:msgId(n), create_time:String(now-n),chat_id:'oc_group',
  sender:{id:'cli_demo',id_type:'app_id',sender_type:'app'}, ...extra});
const group = (text,extra={}) => ({message_id:msgId(90),chat_type:'group',chat_id:'oc_group',
  mentions:[{id:me}],create_time:String(now),message_type:'text',content:JSON.stringify({text:'@_user_1 '+text}),...extra});
const dm = (text,extra={}) => group(text,{chat_type:'p2p',chat_id:'oc_dm',mentions:[],...extra});

function sample(items=[msg(1)],file) {
  const t = {deleted:[],notes:[],reads:[],pages:[],items};
  t.api = {
    async request(method,route,opts) {
      const id = route.split('/').at(-1);
      if (method==='DELETE') {
        assert.equal(opts.retries,0);
        if (id===t.failId) throw {code:230009};
        t.deleted.push(id);
        return {code:0};
      }
      assert.equal(method,'GET');
      t.reads.push(route);
      if (route.startsWith('/im/v1/chats/')) return {data:{chat_mode:t.mode || 'group'}};
      if (route==='/im/v1/messages') {
        if (t.deny) throw {code:t.deny};
        assert.equal(opts.query.sort_type,'ByCreateTimeDesc');
        return {data:t.pages.shift() || {items}};
      }
      return {data:{items:items.filter(m=>m.message_id===id)}};
    },
    async sendMessage(kind,id,body) {
      assert.equal(kind,'open_id');
      assert.equal(id,config.ownerOpenId);
      assert.equal(body.remember,false);
      assert.equal(body.recallNotice,true);
      t.notes.push(body.content.text);
    },
  };
  t.service=new Recall(t.api,config,file);
  t.run=(message,who=sender)=>t.service.intercept(message,who,me);
  return t;
}

test('Event path handles recall before agent, issue workflow or report-only filters',async()=>{
  const t=sample();
  const ctx={feishu:{recall:t.service},bot:me,config,dedup:new Map(),log:{debug(){},warn(){},error(){}}};
  // Pass a real instance to keep class-private routing and duplicate checks active.
  const fake={...config,deepseek:{},rateLimit:{},concurrency:2,logLevel:'error',send:{},ssh:{}};
  const bot=new AgentBot({config:fake,feishu:ctx.feishu,monitor:{isReportOnlyChat:()=>true}});
  bot.bot=me;
  const event={sender,message:group('/撤回',{parent_id:msgId(1)})};
  await bot.onEvent(event);
  await bot.onEvent(event);
  assert.deepEqual(t.deleted,[msgId(1)]);
  assert.equal(t.notes.length,1);
});

test('Only a real owner targeting this bot alone can trigger lookup',async()=>{
  const t=sample();
  for (const user of [{...sender,sender_type:'app'},{...sender,sender_id:{open_id:'ou_other'}}]) await t.run(group('/撤回上一条'),user);
  for (const mentions of [[],[{id:{open_id:'other'}}],[{id:me},{id:{open_id:'other'}}]]) await t.run(group('/撤回上一条',{mentions}));
  assert.equal(t.reads.length+t.deleted.length+t.notes.length,0);
});

test('No implicit fallback from an invalid quote, count or opaque link',async()=>{
  for (const text of ['/撤回','/撤回 0','/撤回 1.2','/撤回 51','/撤回 https://evil.com/a?message_id='+msgId(1),
    '/撤回 https://applink.feishu.cn/client/message/link?token=unknown','/撤回 1 2']) {
    const t=sample();
    await t.run(group(text));
    assert.deepEqual(t.deleted,[]);
    assert.equal(t.reads.length,0);
    assert.equal(t.notes.length,1);
  }
});

test('Quotes never revoke a different bot, a user, a deleted message, or another chat',async()=>{
  for (const extra of [{sender:{id:'cli_wrong',id_type:'app_id',sender_type:'app'}},
    {sender:{id:config.appId,id_type:'open_id',sender_type:'user'}},{deleted:true},{chat_id:'oc_elsewhere'}]) {
    const t=sample([msg(1,extra)]);
    await t.run(group('/撤回',{parent_id:msgId(1)}));
    assert.deepEqual(t.deleted,[]);
  }
});

test('A DM can select a group message by link or ID, not a third-party DM',async()=>{
  for (const mode of ['p2p','group']) {
    const t=sample();
    t.mode=mode;
    const href='https://applink.feishu.cn/client/message/link/open?message_id='+msgId(1);
    await t.run(dm('/撤回 '+href));
    assert.deepEqual(t.deleted,mode==='group'?[msgId(1)]:[]);
  }
  const t=sample();
  await t.run(dm('',{message_type:'post',content:JSON.stringify({content:[[{tag:'text',text:'/撤回 '},
    {tag:'a',text:'link',href:'https://applink.feishu.cn/client/chat/open?messageId='+msgId(1)}]]})}));
  assert.deepEqual(t.deleted,[msgId(1)]);
  const s=sample();
  await s.run(dm('/撤回 '+msgId(1)));
  assert.deepEqual(s.deleted,[msgId(1)]);
});

test('Newest N traverses pages, ignores events after the command and rechecks ownership',async()=>{
  const t=sample([msg(2),msg(4),msg(5)]);
  t.pages=[{items:[msg(0,{create_time:String(now+90)}),msg(1,{deleted:true}),msg(2),msg(3,{sender:{}})],has_more:true,page_token:'n'},
    {items:[msg(2),msg(4),msg(5)]}];
  await t.run(group('/撤回 3'));
  assert.deepEqual(t.deleted,[2,4,5].map(msgId));
  const denied=sample([msg(1,{sender:{}})]);
  denied.pages=[{items:[msg(1)]}];
  await denied.run(group('/撤回上一条'));
  assert.equal(denied.deleted.length,0);
});

test('Receipt fallback persists, avoids feedback, and prevents replay across restarts',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'recall-test-'));
  t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
  const f=path.join(dir,'index.json');
  const p=sample([],f);
  p.service.track(msg(5,{content:'not archived'}));
  p.service.track(msg(3));
  p.service.track(msg(1),true);
  const r=sample([msg(1),msg(3),msg(5)],f);
  r.deny=230027;
  await r.run(group('/撤回上一条'));
  assert.deepEqual(r.deleted,[msgId(3)]);
  const q=sample([msg(1),msg(3),msg(5)],f);
  q.deny=230027;
  await q.run(group('/撤回上一条'));
  assert.deepEqual(q.deleted,[]);
  await q.run(group('/撤回上一条',{message_id:msgId(91)}));
  assert.deepEqual(q.deleted,[msgId(5)]);
  assert.ok(!fs.readFileSync(f,'utf8').includes('not archived'));
});

test('Insufficient targets do not cause partial recall and expiry stops the batch',async()=>{
  const t=sample();
  await t.run(group('/撤回 2'));
  assert.deepEqual(t.deleted,[]);
  const s=sample([msg(1),msg(2),msg(3)]);
  s.failId=msgId(2);
  await s.run(group('/撤回 3'));
  assert.deepEqual(s.deleted,[msgId(1)]);
  assert.match(s.notes[0],/已撤回 1 条.*时限/);
});

test('Both send and reply feed receipts without changing the public result',async()=>{
  const f=new FeishuClient(config);
  const tracked=[];
  f.recall={track:(m,n)=>tracked.push([m.message_id,!!n])};
  f.request=async()=>({data:msg(1)});
  const payload={msgType:'text',content:{text:'test'}};
  assert.equal((await f.replyMessage(msgId(2),payload)).message_id,msgId(1));
  assert.equal((await f.sendMessage('chat_id','oc_group',{...payload,recallNotice:true})).message_id,msgId(1));
  assert.deepEqual(tracked,[[msgId(1),false],[msgId(1),true]]);
});
