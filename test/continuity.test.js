import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { Continuity, needsInput } from '../src/continuity.js';
import { getQuote } from '../src/quote.js';
import { AgentBot } from '../src/bot.js';

const config={ownerOpenId:'ou_admin',appId:'cli_self'};
const message={chat_type:'p2p',chat_id:'oc_test',parent_id:'om_parent',message_id:'om_next'};
const sender={sender_type:'user',sender_id:{open_id:config.ownerOpenId}};
function setup(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'queen-context-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const data={file:path.join(dir,'work.json'),at:Date.now(),alerts:[],replies:[]};
  const api={
    async sendMessage(type,to,m) {
      assert.equal(type,'open_id');
      assert.equal(to,config.ownerOpenId);
      assert.equal(m.remember,false);
      data.alerts.push(m.content.text);
    },
    async replyText(_,text) {data.replies.push(text);},
  };
  data.open=()=>new Continuity({file:data.file,config,api,sleep:async()=>{},now:()=>data.at});
  data.work=data.open();
  return data;
}

test('Only private owner commands persist, replacements and expiry survive restarts',async t=>{
  const d=setup(t);
  const cmd={...message,message_type:'text',content:JSON.stringify({text:'/记住 默认范围=旧值'})};
  await d.work.command({...cmd,chat_type:'group'},sender);
  await d.work.command(cmd,{...sender,sender_type:'app'});
  await d.work.command(cmd,{...sender,sender_id:{open_id:'ou_other'}});
  assert.equal(d.replies.length,0);
  await d.work.command(cmd,sender);
  assert.match(d.open().context(message,'继续'),/旧值/);
  d.work.apply('记住','默认范围=新值 [2天]');
  assert.doesNotMatch(d.open().context(message,'继续'),/旧值/);
  assert.match(d.open().context(message,'继续'),/新值/);
  assert.equal(d.work.context({...message,chat_type:'group'},'继续'),'');
  d.at+=2*86400_000;
  assert.equal(d.open().context(message,'继续'),'');
});

test('No plaintext credential in task ledger, user can forget a fact and close a note',t=>{
  const {work,file,open}=setup(t);
  const token='sk-'+'abcd'.repeat(8);
  work.apply('记住','凭证='+token);
  work.apply('记住','单位=分钟');
  work.apply('忘记','单位');
  work.apply('待办','添加 '+token);
  const task=work.data.tasks[0];
  assert.ok(!fs.readFileSync(file,'utf8').includes(token));
  assert.doesNotMatch(work.context(message,'继续'),/分钟/);
  work.apply('待办','更新 '+task.id+' 需复核');
  assert.match(open().context(message,'继续'),/需复核/);
  work.apply('待办','完成 '+task.id);
  assert.equal(open().lines().length,0);
});

test('Interrupted work is marked for verification, never replayed, and survives a chat reset',t=>{
  const {work,open,alerts}=setup(t);
  work.begin(message,'检查之前的请求');
  const restarted=open();
  restarted.clearConversation();
  assert.match(restarted.apply('待办',''),/未自动重放/);
  assert.equal(alerts.length,0);
  restarted.live=()=>['Issue #99 · 等待回复'];
  assert.match(restarted.context(message,'继续'),/#99/);
  restarted.live=()=>[];
  assert.doesNotMatch(restarted.context(message,'继续'),/#99/);
});

test('Reply ID binds an outstanding clarification, unrelated answers cannot close it',t=>{
  const {work,open}=setup(t);
  const a=work.begin(message,'核对名单');
  work.recordReply(message.message_id,'om_out');
  assert.ok(needsInput('请提供研究单元编号。'));
  work.finish(a,'等你补充','请提供研究单元编号');
  const w=open();
  const unrelated=w.begin({...message,message_id:'other'},'其他请求');
  w.finish(unrelated,'已答复');
  assert.match(w.apply('待办',''),/等你补充/);
  const b=w.begin({...message,message_id:'next',parent_id:'om_out'},'P-01-01');
  assert.equal(b.prior,a.id);
  w.finish(b,'已答复');
  assert.equal(open().lines().length,0);
});

test('Persistent incidents deduplicate, recover once, and never send raw errors',async t=>{
  const d=setup(t);
  const fault=new Error('fetch failed token=bad');
  await d.work.observe('轮询',fault);
  assert.equal(d.alerts.length,0);
  const w=d.open();
  await w.observe('轮询',fault);
  await w.observe('轮询',fault);
  assert.equal(d.alerts.length,1);
  assert.doesNotMatch(d.alerts[0],/bad/);
  assert.match(d.alerts[0],/网络/);
  await d.open().observe('轮询',null);
  await d.open().observe('轮询',null);
  assert.equal(d.alerts.length,2);
  assert.match(d.alerts[1],/恢复/);
});

test('Bounded transient reads and no retries on permission errors',async t=>{
  const {work}=setup(t);
  let times=0;
  const value=await work.read(async()=>{if(++times<3) throw new Error('fetch failed'); return 7;});
  assert.equal(times,3);
  assert.equal(value,7);
  let writes=0;
  await assert.rejects(work.read(async()=>{writes++; throw new Error('403');}));
  assert.equal(writes,1);
});

test('Quote verifies chat, message and sender and extracts only visible card data',async()=>{
  const entry={messageId:'om_parent',chatId:'oc_test',messageType:'interactive',
    sender:{id_type:'app_id',sender_type:'app',id:'cli_peer'},
    content:JSON.stringify({header:{title:{content:'进展'}},body:{elements:[{tag:'markdown',content:'PR #1'},
      {tag:'button',text:'危险按钮',value:{id:'hidden'}}]}})};
  const quote=async extra=>getQuote({message,config,self:'本机',peers:{cli_peer:'搭档'},
    api:{getMessage:async()=>({...entry,...extra})}});
  const result=await quote();
  assert.match(result,/搭档.*\n.*进展.*PR #1/);
  assert.doesNotMatch(result,/本机|危险按钮|hidden/);
  for(const e of [{chatId:'wrong'},{messageId:'wrong'},{deleted:true}]) assert.doesNotMatch(await quote(e),/进展/);
  assert.match(await quote({sender:{...entry.sender,id:'other'}}),/其他机器人/);
  assert.match(await quote({sender:{...entry.sender,id:config.appId}}),/本机/);
  assert.match(await quote({sender:{id_type:'open_id',sender_type:'user',id:'ou_admin'}}),/管理员/);
});

test('Existing event path exposes notes without invoking a model or an approval',async t=>{
  const d=setup(t);
  const api={continuity:d.work};
  const bot=new AgentBot({config:{...config,deepseek:{},rateLimit:{},concurrency:2,logLevel:'error',send:{},ssh:{}},feishu:api});
  const command=async (name,id)=>bot.onEvent({sender,message:{...message,message_id:id,message_type:'text',content:JSON.stringify({text:name})}});
  await command('/待办 添加 核查之前的分配','om_first');
  await command('/待办','om_second');
  assert.equal(d.replies.length,2);
  assert.match(d.replies[1],/核查之前的分配/);
});

import {ClainMcp} from '../src/clain.js';
test('Portal reads can retry without replaying a key operation',async t=>{
  const {work}=setup(t);
  let calls=0;
  const clain=new ClainMcp({url:'https://example.test',token:'fake',fetchImpl:async()=>{calls++;throw Error('fetch failed');}});
  clain.work=work;
  await assert.rejects(clain.call('read_view',{view:'unit_api_key'}));
  assert.equal(calls,3);
  await assert.rejects(clain.setUnitKey('unit','fake'));
  assert.equal(calls,4);
});

test('A full context keeps complete records and prioritizes the quoted task and named fact',t=>{
  const {work}=setup(t);
  for(let i=0;i<20;i++){
    work.apply('记住','查询'+i+'项='+'值'.repeat(206));
    work.event('结果'+i+'文'.repeat(290));
  }
  work.live=()=>Array.from({length:20},(_,i)=>'Issue #'+i+' '+'单'.repeat(185));
  const raw=work.context(message,'继续 #19 查询0项').split('\n')[1];
  const packet=JSON.parse(raw);
  assert.ok(raw.length<=3600);
  assert.equal(packet.本人确认的记忆[0][0],'查询0项');
  assert.match(packet.待办和当前流程[0],/#19 /);
  assert.match(packet.历史事件仅供定位.at(-1)[1],/^结果19/);
});

test('Private owner overview reads live rotation and PR states and drops closed work',t=>{
  const {work}=setup(t);
  const bot=new AgentBot({config:{...config,deepseek:{},rateLimit:{},concurrency:2,logLevel:'error',send:{},ssh:{}},feishu:{continuity:work}});
  const job={number:12,prNumber:14,status:'pr_opened'};
  bot.issues={rotation:{cases:{a:{number:8,messageId:'m'}}},store:{jobs:{b:job}}};
  assert.match(work.apply('待办',''),/Issue #8.*等待群成员回复/);
  assert.match(work.context(message,'继续'),/Issue #12.*PR #14/);
  job.status='merged';
  assert.doesNotMatch(work.context(message,'继续'),/PR #14/);
});
