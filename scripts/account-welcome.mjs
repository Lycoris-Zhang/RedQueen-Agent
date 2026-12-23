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
async function deliver(info,noticeOnly=false) {
 const {username,userName,userId,password}=info;
 if(!/^[a-z_][a-z0-9_.-]{0,31}$/.test(username)||!userId||!userName)throw Error('identity');
 const {rows}=JSON.parse(await portal.call('read_view',{view:'cluster_account',filters:{username},limit:10}));
 if(rows.length!==1||rows[0].user_id!==userId||rows[0].user_name!==userName||rows[0].username!==username||rows[0].status!=='ok')throw Error('unverified');
 const {hit}=await f.findMemberByName(userName);
 if(!hit?.open_id||hit.name!==userName||(info.expected && info.expected!==hit.open_id))throw Error('recipient');
 const personal='/remote_dir/home/'+username;
 const text=[
   userName+'你好，我是红皇后。',
   info.uid?'原集群用户名不符合命名规范，现已改为 '+username+'，原 SSH 私钥仍可使用，无需重新申请。':'祝融集群账号已开通。用户名为 '+username+'，请保管好申请时使用的 SSH 私钥。',
   noticeOnly?'临时密码和个人共享目录尚待确认，办好后我会再私发通知。':'临时密码：'+password+'\n请使用交互式终端首次登录，按提示输入临时密码并设置新的个人密码。请勿转发密码。',
   '存储要求',
   '1. 请勿在 /persist_data 及其任何子目录存放个人文件。这是登录节点的本地存储，写满后可能导致家目录在该盘上的用户无法正常登录或启动程序。',
   '2. 代码、数据、模型、环境、缓存和作业输出请统一放在个人共享目录 '+personal+' 下。'+(noticeOnly?'目录未就绪时请联系管理员。':'目录已创建，登录后执行 cd '+personal+' 即可进入。')+'请勿将大文件留在 /home 或登录节点系统盘上。',
   'GPU 使用权限以研究单元当前状态为准。'
 ].join('\n\n');
 if(dry){ console.log('Recipient and encrypted message verified');return; }
 const result=await f.sendMessage('open_id',hit.open_id,{msgType:'text',content:{text},remember:false,uuid:uuid('account/'+info.id+'/'+noticeOnly)});
 if(!result.message_id)throw Error('no receipt');
 return result.message_id;
}
const marker=path.join(RUNTIME_ROOT,'data','account-scheduled.json');
const scheduled=fs.existsSync(marker)?JSON.parse(fs.readFileSync(marker,'utf8')):null;
let planned=false;
async function processOne(file,info,noticeOnly=false){
 const receipt=file+'.sent';
 if(fs.existsSync(receipt))return;
 if(!dry && Date.now()<info.notifyAfter)return;
 const message=await deliver(info,noticeOnly);
 if(!dry){
   fs.writeFileSync(receipt,JSON.stringify({at:new Date(),message}),{flag:'wx'});
   if(!noticeOnly)fs.unlinkSync(file);
 }
}
async function warn(file) {
 if(dry)throw Error('preflight failed');
 if(!fs.existsSync(file+'.alert')){
   await f.sendMessage('open_id',config.ownerOpenId,{msgType:'text',content:{text:'集群账号通知未能投递，请核对中台实名绑定、开户审批及飞书成员。红皇后将自动重试。'},remember:false,uuid:uuid(file)});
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
