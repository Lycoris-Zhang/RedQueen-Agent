import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {loadGuide,uploadGuide,deliverGuide,verifyMember} from '../src/account-guide.js';

test('Only a verified private guide is uploaded and sent once',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'welcome-'));
 t.after(()=>fs.rmSync(dir,{recursive:true}));
 const bytes=Buffer.from('%PDF-test');
 const sha256=createHash('sha256').update(bytes).digest('hex');
 fs.writeFileSync(path.join(dir,'cluster-guide.json'),JSON.stringify({host:'192.0.2.1',gateway:'192.0.2.2:8443',sha256}));
 const pdf=path.join(dir,'连接集群.pdf');
 fs.writeFileSync(pdf,bytes);
 const guide=loadGuide(dir);
 fs.appendFileSync(pdf,'modified');
 assert.throws(()=>loadGuide(dir));
 let count=0;
 const client={baseUrl:'https://open.feishu.cn/open-apis',tenantAccessToken:async()=>'example',
   async sendMessage(type,id,msg){
     assert.equal(type,'open_id');assert.equal(id,'member');assert.equal(msg.remember,false);
     assert.deepEqual(msg.content,{file_key:'example'});count++;return {message_id:'receipt'};
   }};
 const receipt=path.join(dir,'receipt');
 const upload=(c,g)=>uploadGuide(c,g,async(url,{body})=>{
   assert.equal(body.get('file').name,'连接集群.pdf');
   assert.equal(body.get('file_type'),'pdf');
   return Response.json({code:0,data:{file_key:'example'}});
 });
 await assert.rejects(deliverGuide(client,guide,'member','id',receipt,()=>Promise.reject(Error('scope'))));
 assert.equal(count,0);
 for(let i=0;i<2;i++)await deliverGuide(client,guide,'member','id',receipt,upload);
 assert.equal(count,1);
 await assert.rejects(deliverGuide(client,guide,'other','id',receipt,upload));
});
test('Reject duplicate names and inconsistent bindings',()=>{
 const member={name:'Example',open_id:'member'};
 const check=(people,members)=>verifyMember({people,chatId:'group'},members,'member',{userName:'Example',userId:'one'});
 check({member:'one'},[member]);
 assert.throws(()=>check({},[member,member]));
 assert.throws(()=>check({member:'two'},[member]));
 assert.throws(()=>check({other:'one'},[member]));
});
