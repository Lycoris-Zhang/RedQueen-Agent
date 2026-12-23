import test from 'node:test';
import assert from 'node:assert/strict';
import { Rotation } from '../src/rotation.js';
import { GitHubClient } from '../src/github.js';

const url = 'https://github.com/org/repo/issues/12';
const row = { issue: 12, user_id: 'me', started_at: '2026-01-02', url };
const issue = { number: 12, url, assignees: ['owner'], state: 'open', updatedAt: 'now' };
const info = { at: '2026-01-02', pulls: [{number: 98, author: 'Author', merged: false}], claims: ['Author'] };

function setup() {
  const sent = [];
  const options = {chat:'team', admin:'admin', accounts:{ author:'a' }};
  const state = { data:{}, save(){} };
  const github = { repo:'org/repo', assignmentInfo: async () => info };
  const feishu = {
    listChatMembers: async () => ['a','admin'].map(open_id => ({open_id,name:open_id})),
    sendMessage: async (_, chat, {content}) => { sent.push([chat,content.text]); return {message_id:'msg'}; },
    replyMessage: async (_, {content}) => sent.push(['reply',content.text]),
  };
  const clain = {call: async tool => JSON.stringify(tool === 'whoami' ? {id:'me'} : {rows:[row,{...row,issue:34,finished_at:'done'}]})};
  const r = new Rotation({options,state,github,clain,feishu,log:console,hive:'hive'});
  const scan = async (list=[issue]) => r.scan(await r.active(), list, 'owner', {});
  return {r,scan,sent,github,clain};
}

test('Only live issue IDs create cases. Duplicate scans and bots cannot confirm a handoff', async () => {
  const {r,scan,sent} = setup();
  await scan(); await scan();
  assert.deepEqual(Object.keys(r.cases),['12']);
  assert.match(sent[0][1],/user_id="admin".*[\s\S]*Issue #12.*PR #98.*user_id="a"/);
  assert.equal(sent.filter(([chat])=>chat==='team').length,1);
  const message = {chat_id:'team',message_id:'r',parent_id:'msg',create_time:Date.now()+1,message_type:'text',
    content:JSON.stringify({text:'红皇后接手 Issue #12'})};
  r.reply(message,{app_id:'bot'});
  r.reply(message,{open_id:'other'});
  r.reply({...message,content:JSON.stringify({text:'红皇后接手 Issue #98'})},{open_id:'admin'});
  assert.equal((await scan()).size,0);
  r.reply(message,{open_id:'admin'});
  const ready=await scan();
  assert.equal(ready.get(12).handoff,true);
  assert.equal(ready.has(98),false);
});

test('Existing claims and merged PRs trigger coordination. Only one reminder and no requests after removal', async () => {
  const {r,scan,sent,github} = setup();
  github.assignmentInfo = async () => ({...info,pulls:[{number:88,merged:true,author:'Author'}]});
  await scan();
  assert.match(sent[0][1],/已合并/);
  r.cases[12].asked -= 25*3600000;
  await scan();await scan();
  assert.equal(sent.filter(([chat])=>chat==='team').length,2);
  await r.scan(new Map(), [], 'owner', {});
  assert.deepEqual(r.cases,{});
  assert.match(sent.at(-1)[1],/停止跟踪/);
});

test('A clean issue queues directly. Paused, mismatched or malformed rows never queue', async () => {
  const {r,scan,github,clain} = setup();
  github.assignmentInfo = async () => ({at:info.at,pulls:[],claims:[]});
  assert.deepEqual([...(await scan()).keys()],[12]);
  assert.equal((await r.scan(new Map([[12,{...row,paused:true}]]),[issue],'owner',{})).size,0);
  github.getIssue=async()=>({...issue,assignees:['other']});
  assert.equal((await scan([])).size,0);
  clain.call=async tool=>JSON.stringify(tool==='whoami'?{id:'me'}:{rows:[{...row,url:url.replace('issues','pull')}]});
  await assert.rejects(r.active(),/Ambiguous/);
});

test('A human reply triggers a single follow-up without treating a PR number as an issue', async () => {
  const {r,scan,sent} = setup();
  await scan();
  const message = {chat_id:'team',message_id:'a1',parent_id:'msg',create_time:Date.now()+1,message_type:'text',
    content:JSON.stringify({text:'Issue #12 我还在处理'})};
  r.reply(message,{open_id:'a'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(sent.filter(([chat])=>chat==='reply').length,1);
  assert.equal((await scan()).size,0);
});

test('Timeline distinguishes prior claims, withdrawals and mere PR mentions', async () => {
  const gh = new GitHubClient({repo:'org/repo'});
  const events = ['a','b'].map(login=>({event:'commented',user:{login},body:'认领',created_at:'2026-01-01'}));
  events.push({event:'commented',user:{login:'b'},body:'认领撤回'}, {event:'assigned',assignee:{login:'owner'},created_at:info.at});
  for (const [number,body] of [[21,'See #12'],[22,'Closes #12'],[23,'Closes #123']]) {
    events.push({source:{issue:{number,body,state:'open',repository_url:'https://api.github.com/repos/org/repo',pull_request:{},user:{login:'a'}}}});
  }
  gh.request=async()=>events;
  const result=await gh.assignmentInfo(12,'owner');
  assert.deepEqual(result.claims,['a']);
  assert.deepEqual(result.covered,[22]);
});

test('Natural handoffs require a real, unambiguous participant and evidence in the reply', async () => {
  for (const [text, sender, expected] of [
    ['#12 后面就交给红皇后处理吧','a',true],
    ['这个我不做了，红皇后你来接手吧','admin',true],
    ['#12 先不要让红皇后接手','admin',false],
    ['#12 接手吗？','admin',false],
    ['#12 收到','admin',false],
    ['#12 交给红皇后处理','other',false],
  ]) {
    const {r,scan}=setup();
    await scan();
    r.provider={runTurn:async opts=>{
      assert.deepEqual(opts.tools,[]);
      return {text:JSON.stringify([{issue:12,decision:'handoff',quote:text}])};
    }};
    await r.reply({chat_id:'team',message_id:'a1',parent_id:'msg',create_time:Date.now()+1,message_type:'text',
      content:JSON.stringify({text})},{open_id:sender});
    assert.equal((await scan()).has(12),expected,text);
  }
});

test('Mixed replies are bound to exact issue numbers, never prefixes or fabricated evidence', async () => {
  const {r}=setup();
  r.provider={runTurn:async()=>({text:JSON.stringify([
    {issue:12,decision:'handoff',quote:'#123 交给红皇后处理'},
    {issue:123,decision:'handoff',quote:'#123 交给红皇后处理'},
    {issue:124,decision:'handoff',quote:'#124 你来负责'},
  ])})};
  const decisions=await r.classify('#123 交给红皇后处理，#12 原来的人继续做',[12,123,124].map(number=>({number})),'负责人');
  assert.deepEqual([...decisions],[[123,'handoff']]);
});
