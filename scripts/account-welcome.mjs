import {loadGuide,deliverGuide,verifyMember} from '../src/account-guide.js';
import {welcomeText} from '../src/account-welcome-text.js';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {loadConfig,loadDotEnv,RUNTIME_ROOT} from '../src/config.js';
import {FeishuClient} from '../src/feishu.js';
import {ClainMcp} from '../src/clain.js';
import {applyProxyFromEnv} from '../src/proxy.js';

const inbox=process.env.WELCOME_INBOX;
const dry=process.argv.includes('--check');
loadDotEnv();applyProxyFromEnv();
const {config}=loadConfig();
const f=new FeishuClient({...config,domain:config.feishuDomain});
const portal=new ClainMcp(config.clain);
const uuid=s=>createHash('sha256').update(s).digest('hex').slice(0,32);
function decrypt(file) {
 const ps='Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd()); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($b,$null,"CurrentUser"))';
 const r=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',ps],{input:fs.readFileSync(file,'utf8'),encoding:'utf8',windowsHide:true});
 if(r.status!==0)throw Error('decrypt');
 return JSON.parse(Buffer.from(r.stdout.trim(),'base64').toString('utf8'));
}
async function deliver(file,info,noticeOnly=false) {
 const {username,userName,userId}=info;
 if(!/^[a-z_][a-z0-9_.-]{0,31}$/.test(username)||!userId||!userName)throw Error('identity');
 const {rows}=JSON.parse(await portal.call('read_view',{view:'cluster_account',filters:{username},limit:10}));
 if(rows.length!==1||rows[0].user_id!==userId||rows[0].user_name!==userName||rows[0].username!==username||rows[0].status!=='ok')throw Error('unverified');
 const {hit}=await f.findMemberByName(userName);
 if(!hit?.open_id||hit.name!==userName||(info.expected && info.expected!==hit.open_id))throw Error('recipient');
 const dir=path.join(RUNTIME_ROOT,'data');
 const guide=noticeOnly?null:loadGuide(dir);
 const sentText=file+'.text';
 const target=uuid(hit.open_id);
 const prior=fs.existsSync(sentText)?JSON.parse(fs.readFileSync(sentText,'utf8')):null;
 if(prior&&(prior.target!==target||!prior.message))throw Error('Recipient changed');
 if(guide){
   const bindings=JSON.parse(fs.readFileSync(path.join(dir,'quota-bindings.json'),'utf8'));
   verifyMember(bindings,await f.listChatMembers(bindings.chatId),hit.open_id,info);
 }
 const text=welcomeText(info,noticeOnly,guide);
 if(dry){ console.log('Recipient and encrypted message verified');return; }
 let attachmentFailed=false;
 if(guide){
   try{await deliverGuide(f,guide,hit.open_id,uuid('guide/'+info.id),file+'.guide');}
   catch{attachmentFailed=true;}
 }
 if(prior){
   if(attachmentFailed)throw Error('guide');
   return prior.message;
 }
 const result=await f.sendMessage('open_id',hit.open_id,{msgType:'text',content:{text},remember:false,uuid:uuid('account/'+info.id+'/'+noticeOnly)});
 if(!result.message_id)throw Error('no receipt');
 fs.writeFileSync(sentText,JSON.stringify({target,message:result.message_id}),{flag:'wx'});
 if(attachmentFailed)throw Error('guide');
 return result.message_id;
}
const marker=path.join(RUNTIME_ROOT,'data','account-scheduled.json');
const scheduled=fs.existsSync(marker)?JSON.parse(fs.readFileSync(marker,'utf8')):null;
let planned=false;
async function processOne(file,info,noticeOnly=false){
 const receipt=file+'.sent';
 if(fs.existsSync(receipt))return;
 if(!dry && Date.now()<info.notifyAfter)return;
 const message=await deliver(file,info,noticeOnly);
 if(!dry){
   fs.writeFileSync(receipt,JSON.stringify({at:new Date(),message}),{flag:'wx'});
   if(!noticeOnly)fs.unlinkSync(file);
 }
}
async function warn(file) {
 if(dry)throw Error('preflight failed');
 if(!fs.existsSync(file+'.alert')){
   await f.sendMessage('open_id',config.ownerOpenId,{msgType:'text',content:{text:fs.existsSync(file+'.text')?'开户说明已私发，连接集群.pdf 尚未送达。请检查飞书文件上传权限 im:resource:upload，红皇后将自动重试附件。':'集群账号通知未能投递，请核对中台实名绑定、开户审批及飞书成员。红皇后将自动重试。'},remember:false,uuid:uuid(file)});
   fs.writeFileSync(file+'.alert',new Date().toISOString());
 }
}
for(const name of fs.readdirSync(inbox).filter(n=>/^[a-z0-9]{3,12}\.ready$/.test(n))){
 const file=path.join(inbox,name);
 try {
   const info=decrypt(file);
   if(info.id===scheduled?.id){
     planned=true;
     info.expected=scheduled.expected;
     info.notifyAfter=scheduled.notifyAfter;
   }
   await processOne(file,info);
   if(!dry && info.id===scheduled?.id && fs.existsSync(file+'.sent'))fs.writeFileSync(marker+'.sent',new Date().toISOString());
 }catch{await warn(file);}
}
if(scheduled&&!planned&&!fs.existsSync(marker+'.sent')){
 try{await processOne(marker,scheduled,true);}catch{await warn(marker);}
}
