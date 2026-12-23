import test from 'node:test';
import assert from 'node:assert/strict';
import { UnitKeySync } from '../src/unitkeys.js';
import { ClainMcp } from '../src/clain.js';

function fixture(ops = [], over = {}) {
  const calls = [], beats = [], done = [];
  const row = {project_id:'unit',project_code:'P-01',api_quota:10,api_unit:'美元',has_key:true,key_id:'correct',...over};
  let keys = [{id:'correct',name:'example',limit:10,spent:0,tail:''}];
  const clain = {
    call:async (_,args) => JSON.stringify({rows:args.view==='unit_api_key'?[row]:ops}),
    callAction:async (_,args)=>done.push(args),
    reportApiHeartbeat:async text=>beats.push(text),
  };
  const gr = {
    listKeys:async()=>keys,
    deleteKey:async()=>calls.push('delete'),
    setLimit:async (id,amount)=>{calls.push([id,amount]); keys[0].limit=amount;},
  };
  return {sync:new UnitKeySync({clain,gr}),gr,clain,calls,beats,done};
}
test('A successful idle reconciliation reports a heartbeat without changing keys', async () => {
  const {sync,calls,beats}=fixture();
  await sync.run();
  assert.equal(beats.length,1);
  assert.deepEqual(calls,[]);
});
test('No heartbeat when the operation queue or key inventory cannot be read',async()=>{
  for(const target of ['queue','keys']) {
    const {sync,clain,gr,beats}=fixture();
    if(target==='queue') {
      const call=clain.call;
      clain.call=async (name,args)=>{if(args.view==='unit_key_op') throw Error('offline'); return call(name,args);};
    } else gr.listKeys=async()=>[];
    await assert.rejects(sync.run());
    assert.equal(beats.length,0);
  }
});
test('Stalled tickets cannot lower an existing budget',async()=>{
  const {sync,calls,done}=fixture([{op:'quota',project_id:'unit',current_key_id:'correct',api_quota:0.01}],{paused_stalled:true});
  await sync.run();
  assert.deepEqual(calls,[]);
  assert.equal(done[0].ok,false);
});
test('Unknown operations and mismatched platform IDs do not touch a key',async()=>{
  for(const op of ['quota','other']) {
    const {sync,calls,done}=fixture([{op,project_id:'unit',current_key_id:'wrong',api_quota:0.01}]);
    await sync.run();
    assert.deepEqual(calls,[]);
    assert.equal(done[0].ok,false);
  }
});
test('The heartbeat endpoint fixes its scope to apikey',async()=>{
  const c=new ClainMcp({url:'https://example.test',token:'test',fetchImpl:async(_,opts)=>{
    const params=JSON.parse(opts.body).params;
    assert.deepEqual(params.arguments,{action:'sync_heartbeat',args:{name:'apikey',note:'ok'}});
    return new Response(JSON.stringify({result:{content:[{type:'text',text:'{}'}]}}));
  }});
  await c.reportApiHeartbeat('ok');
  await assert.rejects(c.callAction('sync_heartbeat',{name:'cluster'}));
});

test('Ordinary reconciliation and tickets can only increase existing budgets', async () => {
  for (const amount of [0.01, 9, 10, 15]) {
    for (const ops of [[], [{op:'quota', project_id:'unit', current_key_id:'correct', api_quota:amount}]]) {
      const {sync,calls}=fixture(ops,{api_quota:amount});
      await sync.run({manual:true});
      assert.deepEqual(calls,amount > 10 ? [['correct',amount]] : []);
    }
  }
});

test('Only a verified live unit can clear a missing key alert',async()=>{
  for(const amount of [0,10]) {
    const {sync,clain}=fixture([],{project_code:'P-01-01',api_quota:amount});
    const events=[];
    clain.work={observe:async (key,error)=>events.push([key,error])};
    await sync.run();
    assert.deepEqual(events,amount===0?[]:[['API Key 未匹配 P-01-01',null]]);
  }
});
