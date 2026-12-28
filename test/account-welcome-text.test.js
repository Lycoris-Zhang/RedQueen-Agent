import test from 'node:test';
import assert from 'node:assert/strict';
import {welcomeText} from '../src/account-welcome-text.js';
const info={username:'sample',userName:'Example',password:'temporary-example'};
test('First login instructions separate SSH passphrase from the temporary password',()=>{
 for(const uid of [null,1234]){
  const msg=welcomeText({...info,uid},false,{gateway:'192.0.2.1:8443',host:'192.0.2.2',vpnUser:'example-user',vpnPassword:'example-vpn'});
  assert.doesNotMatch(msg,/pdf|附件/i);
  assert.match(msg,/VPN 用户名：example-user\nVPN 密码：example-vpn/);
  assert.equal(msg.split(info.password).length,2);
  for(const part of ['通用 VPN','https://192.0.2.1:8443','sample@192.0.2.2','Enter passphrase for key','Current password','New password','Retype new password','passwd','cd /remote_dir/home/sample','mkdir -p projects'])assert.ok(msg.includes(part));
 }
});
test('Pending notices never disclose credentials or imply provisioning is complete',()=>{
 const msg=welcomeText(info,true);
 assert.ok(!msg.includes(info.password));
 assert.doesNotMatch(msg,/New password|mkdir -p/);
 assert.throws(()=>welcomeText({...info,password:null}));
});
test('Incomplete VPN settings fail closed',()=>assert.throws(()=>welcomeText(info),/settings/));
