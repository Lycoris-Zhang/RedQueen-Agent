import test from 'node:test';
import assert from 'node:assert/strict';
import {verifyMember} from '../src/account-guide.js';
test('Reject duplicate names and inconsistent bindings',()=>{
 const member={name:'Example',open_id:'member'};
 const check=(people,members)=>verifyMember({people,chatId:'group'},members,'member',{userName:'Example',userId:'one'});
 check({member:'one'},[member]);
 assert.throws(()=>check({},[member,member]));
 assert.throws(()=>check({member:'two'},[member]));
 assert.throws(()=>check({other:'one'},[member]));
});
