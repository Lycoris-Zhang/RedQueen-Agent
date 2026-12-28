import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isIPv4} from 'node:net';

const filename='连接集群.pdf';
export function loadGuide(dir) {
  const {gateway,host,sha256}=JSON.parse(fs.readFileSync(path.join(dir,'cluster-guide.json'),'utf8'));
  const bytes=fs.readFileSync(path.join(dir,filename));
  const [ip,port]=String(gateway).split(':');
  if(!isIPv4(host)||!isIPv4(ip)||gateway!==ip+':'+Number(port)||!(port>0&&port<=65535)
    ||bytes.subarray(0,5).toString()!=='%PDF-'||createHash('sha256').update(bytes).digest('hex')!==sha256)
    throw Error('Invalid cluster guide');
  return {gateway,host,bytes};
}

export async function uploadGuide(client,guide,request=fetch) {
  if(client.baseUrl!=='https://open.feishu.cn/open-apis') throw Error('Unexpected file destination');
  const body=new FormData();
  body.set('file_type','pdf');
  body.set('file_name',filename);
  body.set('file',new Blob([guide.bytes],{type:'application/pdf'}),filename);
  const res=await request(client.baseUrl+'/im/v1/files',{
    method:'POST',body,redirect:'error',signal:AbortSignal.timeout(30000),
    headers:{Authorization:'Bearer '+await client.tenantAccessToken()}
  });
  const response=await res.json();
  if(!res.ok||response.code!==0||!response.data?.file_key) throw Error('Guide upload failed '+res.status+' '+Number(response.code));
  return response.data.file_key;
}

export function verifyMember({people,chatId},members,recipient,info) {
  const matches=members.filter(m=>m.name===info.userName);
  if(!chatId||!recipient||matches.length!==1||matches[0].open_id!==recipient||
     (Object.hasOwn(people,recipient)&&people[recipient]!==info.userId)||
     Object.entries(people).some(([id,user])=>user===info.userId&&id!==recipient))
    throw Error('Unverified cluster recipient');
}

export async function deliverGuide(client,guide,recipient,uuid,receipt,upload=uploadGuide) {
  const target=createHash('sha256').update(recipient).digest('hex');
  if(fs.existsSync(receipt)){
    const saved=JSON.parse(fs.readFileSync(receipt,'utf8'));
    if(saved.target!==target||!saved.message) throw Error('Guide receipt mismatch');
    return;
  }
  const file_key=await upload(client,guide);
  const result=await client.sendMessage('open_id',recipient,{msgType:'file',content:{file_key},remember:false,uuid});
  if(!result.message_id) throw Error('Missing guide receipt');
  fs.writeFileSync(receipt,JSON.stringify({target,message:result.message_id}),{flag:'wx'});
}
