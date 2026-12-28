export function verifyMember({people,chatId},members,recipient,info) {
  const matches=members.filter(m=>m.name===info.userName);
  if(!chatId||!recipient||matches.length!==1||matches[0].open_id!==recipient||
     (Object.hasOwn(people,recipient)&&people[recipient]!==info.userId)||
     Object.entries(people).some(([id,user])=>user===info.userId&&id!==recipient))
    throw Error('Unverified cluster recipient');
}
