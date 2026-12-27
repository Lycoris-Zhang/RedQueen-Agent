import test from 'node:test';
import assert from 'node:assert/strict';
import {welcomeText} from '../src/account-welcome-text.js';
const info={username:'sample',userName:'Example',password:'temporary-example'};
test('First login instructions separate SSH passphrase from the temporary password',()=>{
 for(const uid of [null,1234]){
  const msg=welcomeText({...info,uid});
  assert.equal(msg.split(info.password).length,2);
  for(const part of ['Enter passphrase for key','Current password','New password','Retype new password','passwd','cd /remote_dir/home/sample','mkdir -p projects'])assert.ok(msg.includes(part));
 }
});
test('Pending notices never disclose credentials or imply provisioning is complete',()=>{
 const msg=welcomeText(info,true);
 assert.ok(!msg.includes(info.password));
 assert.doesNotMatch(msg,/New password|mkdir -p/);
 assert.throws(()=>welcomeText({...info,password:null}));
});
