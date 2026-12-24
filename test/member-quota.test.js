import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentBot } from '../src/bot.js';
import { MemberQuota } from '../src/member-quota.js';
import { GreatRouterClient } from '../src/greatrouter.js';
import { Contacts } from '../src/contacts.js';
import { FakeFeishu, feishuEvent, silent, testConfig } from './helpers.js';

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rq-member-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'bindings.json');
  fs.writeFileSync(file, JSON.stringify({ chatId: 'team', people: {ou_user:'a'}, legacy: {two:{id:'2',at:'day',hint:'hint'}} }));
  const contacts = new Contacts();
  const team = [{open_id:'ou_user',name:'Member'}];
  const feishu = new FakeFeishu();
  feishu.listChatMembers = async id => { assert.equal(id,'team'); return team; };
  const db = {
    person_pick: [{id:'person',user_id:'a',name:'Member',linked:true}],
    project: [{id:'one',owner_id:'a'}, {id:'three',owner_id:'b'}],
    project_member: [{project_id:'two',user_id:'a',person_id:'person',linked:true,left_on:null}],
    unit_api_key: ['one','two','three'].map((id,i)=>({
      project_id:id, project_code:'P-01-0'+(i+1), has_key:true, key_id:i===1?null:String(i+1),
      key_set_at:'day',key_hint:'hint',paused:false,can_get:true,project_name:i===2?'SECRET-NAME':'Example',
    })),
  };
  const calls = [];
  const clain = {call:async (action,{view})=>{
    assert.equal(action,'read_view');
    calls.push(view);
    return JSON.stringify({count:db[view].length,rows:db[view]});
  }};
  const keys = db.unit_api_key.map((u,i)=>({
    id:i+1,name:'unit-'+u.project_code+'-Secret',api_key:'SECRET-KEY',status:'active',
    effective_limit_milli_cents:i===2?99900000:10000000,budget_used_milli_cents:3650000,
    budget_remaining_milli_cents:6350000,budget_available_milli_cents:6250000,account_balance_milli_cents:88800000,
  }));
  const gr = new GreatRouterClient({});
  gr.rawKeys = async ()=>{calls.push('budgets');return {api_keys:keys};};
  const memberQuota = new MemberQuota({gr,feishu,contacts,file,clain});
  const bot = new AgentBot({config:testConfig({GROUP_REQUIRE_MENTION:'false'}),feishu,contacts,memberQuota,logger:silent});
  async function send(text,options) {
    const n=feishu.replies.length;
    await bot.onEvent(feishuEvent(text,options));
    return feishu.replies.slice(n).find(x => x.text !== '正在查询额度…')?.text;
  }
  return {send,bot,feishu,team,db,keys,contacts,calls,clain,gr};
}

test('Private quota bypasses only the normal DM reply list, covers owners and direct members',async t=>{
  const {send,calls}=setup(t);
  assert.equal(await send('Hello'),undefined);
  assert.equal(await send('/gr'),undefined);
  const msg=await send('/查询额度');
  assert.match(msg,/P-01-01/);
  assert.match(msg,/P-01-02/);
  assert.match(msg,/\$100\.00 .*\$36\.50（36\.50%）/);
  assert.match(msg,/剩余 \$63\.50 .*当前可用 \$62\.50/);
  assert.doesNotMatch(msg,/888|999|SECRET|Secret|P-01-03|hint/);
  assert.deepEqual(calls.filter(x=>x==='budgets'),['budgets']);
  assert.doesNotMatch(await send('/查询额度 p-01-02'),/P-01-01/);
});
test('Groups, app events, nonmembers and arbitrary arguments cannot retrieve amounts',async t=>{
  const {send,bot,feishu,calls}=setup(t);
  const msg=await send('/查询额度',{chatType:'group',mentions:[{id:{open_id:'ou_bot'}}]});
  assert.match(msg,/私聊/);
  const ev=feishuEvent('/查询额度');ev.sender.sender_type='app'; await bot.onEvent(ev);
  assert.equal(feishu.replies.length,1);
  assert.doesNotMatch(await send('/查询额度 sk-SECRET'),/SECRET|\$/);
  assert.doesNotMatch(await send('/查询额度',{user:'ou_unknown'}),/P-01|\$/);
  assert.equal(calls.length,0);
  assert.equal(await send('/查询额度 P-01-03'),await send('/查询额度 P-99-99'));
  assert.ok(!calls.includes('budgets'));
});
test('An expired membership loses access on the next message even with admin can_get',async t=>{
  const {db,send}=setup(t);
  assert.match(await send('/查询额度 P-01-02'),/\$/);
  db.project_member[0].left_on='2026-12-22';
  assert.doesNotMatch(await send('/查询额度 P-01-02'),/\$/);
  db.project[0].owner_id='b';
  assert.doesNotMatch(await send('/查询额度'),/\$/);
});
test('Blocked contacts, duplicate display names and recycled identities fail closed',async t=>{
  const {team,send,db,contacts,calls}=setup(t);
  contacts.deny('Member');
  assert.equal(await send('/查询额度'),undefined);
  contacts.unblock('Member');
  team.push({open_id:'ou_other',name:'Member'});
  assert.doesNotMatch(await send('/查询额度'),/\$/);
  team.pop();
  db.person_pick[0].user_id='new-user';
  assert.doesNotMatch(await send('/查询额度'),/\$/);
  assert.ok(!calls.includes('budgets'));
});
test('Replacement, duplicate keys, invalid IDs and missing usage never report zero',async t=>{
  const {keys,db,send}=setup(t);
  db.unit_api_key[1].key_set_at='tomorrow';
  keys.push({...keys[0],id:'duplicate'});
  assert.doesNotMatch(await send('/查询额度'),/\$/);
  keys.pop();
  keys[0].id=3;
  assert.doesNotMatch(await send('/查询额度'),/\$/);
  keys[0].id=1;
  delete keys[0].budget_used_milli_cents;
  assert.doesNotMatch(await send('/查询额度'),/\$/);
});
test('Errors are redacted and tiny charges retain precision',async t=>{
  const {send,keys,clain}=setup(t);
  keys[0].budget_used_milli_cents=1;
  assert.match(await send('/查询额度'),/\$0\.00001/);
  clain.call=async()=>{throw new Error('SECRET')};
  const msg=await send('/查询额度');
  assert.match(msg,/重试/);
  assert.doesNotMatch(msg,/SECRET|\$/);
});
test('Partial roster, duplicate delivery and missing monetary fields do not cause disclosure',async t=>{
  const {clain,bot,feishu,calls}=setup(t);
  clain.call=async()=>JSON.stringify({count:2, rows:[{name:'Member',id:'person',linked:true,user_id:'a'}]});
  const ev=feishuEvent('/查询额度');
  await bot.onEvent(ev);
  await bot.onEvent(ev);
  assert.equal(feishu.replies.length,2);
  assert.equal(feishu.replies[0].text,'正在查询额度…');
  assert.match(feishu.replies[1].text,/重试/);
  assert.ok(!calls.includes('budgets'));
});
test('Legacy binding cannot follow a changed hint and a real zero remains visible',async t=>{
  const {keys,db,send}=setup(t);
  db.unit_api_key[1].key_hint='changed';
  Object.assign(keys[0],{budget_used_milli_cents:10000000,budget_remaining_milli_cents:0,budget_available_milli_cents:0});
  const msg=await send('/查询额度');
  assert.match(msg,/当前可用 \$0\.00/);
  assert.match(msg,/P-01-02「Example」\n成员：暂无可核实名单\n暂时无法核实/);
});

test('Shared GPU hours are scoped to verified current membership and survive API downtime', async t => {
  const {send, db, gr} = setup(t);
  db.cluster_quota = db.unit_api_key.map(u => ({
    project_id:u.project_id, project_code:u.project_code, members:[{user_id:'a',cluster_user:'SECRET'}],
    qos:'unit_'+u.project_code.toLowerCase().replaceAll('-','_'), granted_hours:'100',
    used_hours:'64.5',expired_hours:'10',left_hours:'25.5',paused:false,
  }));
  const msg = await send('/查询额度');
  assert.match(msg,/\$100/);
  assert.match(msg,/unit_p_01_02 · 剩余 25.5 卡时/);
  assert.doesNotMatch(msg,/SECRET|unit_p_01_03/);
  gr.listBudgets = async () => { throw Error('SECRET'); };
  db.cluster_quota[1].left_hours = '0';
  assert.match(await send('/查询额度 P-01-02'), /剩余 0 卡时/);
  db.unit_api_key = [];
  assert.match(await send('/查询额度 P-01-02'), /unit_p_01_02/);
  db.project_member[0].left_on = '2026-01-01';
  assert.doesNotMatch(await send('/查询额度'), /unit_p_01_02/);
});
test('Invalid GPU data never becomes a balance or discloses an unrelated QOS', async t => {
  const {send,db}=setup(t);
  const row={project_id:'one',project_code:'P-01-01',qos:'unit_p_01_01',members:[{user_id:'a'}],
    granted_hours:10,used_hours:0,expired_hours:0,left_hours:10};
  for(const change of [{qos:'SECRET'},{members:[]},{left_hours:null},{project_id:'wrong'}]){
    db.cluster_quota=[{...row,...change}];
    assert.doesNotMatch(await send('/查询额度 P-01-01'),/SECRET|剩余 \d+ 卡时/);
  }
});

test('Quota acknowledgement precedes directory lookup, fast queries stay combined', async t=>{
  const {send,feishu}=setup(t);
  const list=feishu.listChatMembers;
  feishu.listChatMembers=async id=>{
    assert.equal(feishu.replies[0].text,'正在查询额度…');
    return list(id);
  };
  assert.match(await send('/查询额度'),/\$100/);
  assert.equal(feishu.replies.length,2);
});
test('Slow budgets deliver GPU first and retain GPU if the early reply fails',async t=>{
  const {bot,db,gr}=setup(t);
  db.cluster_quota=[{project_id:'one',project_code:'P-01-01',qos:'unit_p_01_01',
    members:[{user_id:'a',name:'Member'}],granted_hours:10,used_hours:2,expired_hours:0,left_hours:8}];
  const list=gr.listBudgets.bind(gr);
  for(const delivered of [true,false]){
    let release;
    gr.listBudgets=()=>new Promise(resolve=>{release=()=>resolve(list())});
    const result=await bot.memberQuota.query('ou_user','P-01-01',{delayMs:1,partial:async text=>{
      assert.match(text,/剩余 8 卡时/);
      assert.match(text,/成员：Member/);
      release();
      return delivered;
    }});
    assert.match(result,/\$100/);
    assert.equal(result.includes('剩余 8 卡时'),!delivered);
    assert.match(result,/成员：Member/);
  }
});

test('Unit headings identify owners and members without exposing other rosters or account IDs',async t=>{
  const {send,db}=setup(t);
  db.cluster_quota=db.unit_api_key.map(u=>({
    project_id:u.project_id,project_code:u.project_code,project_name:'Example Unit',
    qos:'unit_'+u.project_code.toLowerCase().replaceAll('-','_'),
    members:[{user_id:'a',name:'Member',cluster_user:'SECRET'},
      {user_id:'b',name:u.project_id==='three'?'SECRET':'Lead',owner:true},
      {user_id:'b',name:'Lead'}],
  }));
  const text=await send('/查询额度');
  assert.match(text,/P-01-02「Example Unit」\n成员：Lead（负责人）、Member\n/);
  assert.doesNotMatch(text,/SECRET|P-01-03/);
  db.cluster_quota[1].members.shift();
  assert.doesNotMatch(await send('/查询额度 P-01-02'),/Lead/);
});

test('First private query binds a unique internal human and preserves pinned IDs and legacy keys',async t=>{
  const {bot,db,feishu,team}=setup(t);
  const q=bot.memberQuota;
  team.push({open_id:'ou_new',name:'New Member'});
  db.person_pick.push({id:'new',user_id:'b',name:'New Member',linked:true});
  const group=team.map(m=>({member_id:m.open_id,name:m.name,tenant_key:'local',is_agent:false}));
  let external=true;
  feishu.request=async (method,path)=>({data:path.endsWith('/members')?{items:group,has_more:false}:{external}});
  const before=fs.readFileSync(q.file,'utf8');
  await q.query('ou_new');
  external=false;
  group.push({...group[1],member_id:'ou_duplicate'});
  await q.query('ou_new');
  group.pop();
  group[1].is_agent=true;
  await q.query('ou_new');
  group[1].is_agent=false;
  group[1].tenant_key='other';
  await q.query('ou_new');
  assert.equal(fs.readFileSync(q.file,'utf8'),before);
  group[1].tenant_key='local';
  const replies=await Promise.all([q.query('ou_new'),q.query('ou_new')]);
  for(const msg of replies) {assert.match(msg,/P-01-03/);assert.doesNotMatch(msg,/P-01-01/);}
  const after=JSON.parse(fs.readFileSync(q.file));
  assert.deepEqual(after.people,{ou_user:'a',ou_new:'b'});
  assert.deepEqual(after.legacy,JSON.parse(before).legacy);
  group[1].member_id='ou_changed';
  await q.query('ou_changed');
  assert.deepEqual(JSON.parse(fs.readFileSync(q.file)).people,after.people);
});
