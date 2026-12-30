// v42: Space (anonimo/reacao/post compartilhado/link/teto 10),
// digitando, grupo (fixadas multiplas/settings/adicionar/
// desaparecer) e datas reais. Rodar: node tests/video185.mjs
import { ScorpState } from '../worker/src/index.js';
let pass=0,fail=0;
const ok=(n,c,e='')=>{if(c){pass++;console.log('  ok  '+n);}else{fail++;console.log('FALHA '+n+(e?' — '+e:''));}};
const store=new Map([['db',{accounts:[],sessions:{},uploads:{},
  state:{posts:[],users:[],followEdges:{}},updatedAt:new Date().toISOString()}]]);
const ctx={_init:null,blockConcurrencyWhile(fn){this._init=fn();},
  storage:{async get(k){if(Array.isArray(k))return new Map(k.filter(x=>store.has(x)).map(x=>[x,store.get(x)]));return store.get(k);},
  async put(k,v){if(k&&typeof k==='object')for(const[a,b]of Object.entries(k))store.set(a,b);else store.set(k,v);},
  async delete(k){for(const x of[].concat(k))store.delete(x);}}};
const api=new ScorpState(ctx,{});await ctx._init;
const j=async(m,p,body,token)=>{const r=await api.fetch(new Request('http://local'+p,{method:m,
  headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},
  body:body===undefined?undefined:JSON.stringify(body)}));
  let data=null;try{data=await r.json();}catch{}return{status:r.status,data};};
const reg=(u)=>j('POST','/api/auth/register',{name:u,username:u,email:u+'@exemplo.com',birthDate:'1990-01-01',password:'segredo1'});
const stateOf=async(t)=>(await j('GET','/api/state',undefined,t)).data;
ok('health version=49',(await j('GET','/api/health')).data.version===49);
const A=await reg('host_v'),B=await reg('ouvinte_v'),C=await reg('terceiro_v');
const [tA,tB,tC]=[A.data.token,B.data.token,C.data.token];
const [idA,idB,idC]=[A.data.user.id,B.data.user.id,C.data.user.id];
ok('joinedDate real (mes/ano)',/de 2026|de 2027/.test(A.data.user.joinedDate||''),A.data.user.joinedDate);
ok('verifiedSince null sem premium',A.data.user.verifiedSince===null);
// Space publico do host + post p/ compartilhar
await j('POST','/api/sync',{spaces:[{id:'sp_v',hostId:idA,title:'Treta boa',status:'live',
  visibility:'public',participants:[{userId:idA,id:idA,role:'host'}],chatMessages:[]}]},tA);
await j('POST','/api/sync',{posts:[{id:'post_v1',authorId:idA,content:'post compartilhavel',createdAt:new Date().toISOString()}]},tA);
const postId=(await stateOf(tA)).posts[0].id;
// ouvinte entra anonimo + reage + compartilha post
let sp=(await stateOf(tB)).spaces.find(x=>x.id==='sp_v');
sp.participants.push({userId:idB,id:idB,role:'listener',anonymous:true});
sp.reactions=[{id:'r1',userId:idB,emoji:'❤️',at:new Date().toISOString()}];
sp.sharedPosts=[{id:'s1',userId:idB,postId,at:new Date().toISOString()}];
await j('POST','/api/sync',{spaces:[sp]},tB);
const spHost=(await stateOf(tA)).spaces.find(x=>x.id==='sp_v');
ok('anonimo nao aparece p/ host',!spHost.participants.some(p=>(p.userId||p.id)===idB));
ok('anonymousCount=1 p/ host',spHost.anonymousCount===1);
ok('reacao do ouvinte sincronizou',spHost.reactions?.length===1);
ok('post compartilhado sincronizou',spHost.sharedPosts?.[0]?.postId===postId);
const spSelf=(await stateOf(tB)).spaces.find(x=>x.id==='sp_v');
ok('anonimo se ve',spSelf.participants.some(p=>(p.userId||p.id)===idB&&p.anonymous));
// forja: terceiro nao compartilha post inexistente nem reacao alheia
let sp2=(await stateOf(tC)).spaces.find(x=>x.id==='sp_v');
sp2.participants.push({userId:idC,id:idC,role:'listener'});
sp2.sharedPosts=[{id:'sX',userId:idC,postId:'nao_existe'}];
sp2.reactions=[{id:'rX',userId:idB,emoji:'❤️'}];
await j('POST','/api/sync',{spaces:[sp2]},tC);
const sp3=(await stateOf(tA)).spaces.find(x=>x.id==='sp_v');
ok('sharedPost inexistente barrado',!sp3.sharedPosts.some(x=>x.id==='sX'));
ok('reacao forjada barrada',!sp3.reactions.some(x=>x.id==='rX'));
// link de Space em post vira spaceId; privado alheio nao
await j('POST','/api/sync',{posts:[{id:'post_v2',authorId:idB,content:'entra https://scorpx.pages.dev/#/space/sp_v',createdAt:new Date().toISOString()}]},tB);
ok('link de Space anexa spaceId',(await stateOf(tB)).posts.some(p=>p.spaceId==='sp_v'));
await j('POST','/api/sync',{spaces:[{id:'sp_priv',hostId:idA,title:'priv',status:'live',
  visibility:'private',isPrivate:true,participants:[{userId:idA,id:idA,role:'host'}]}]},tA);
await j('POST','/api/sync',{posts:[{id:'post_v3',authorId:idB,content:'olha https://scorpx.pages.dev/#/space/sp_priv',createdAt:new Date().toISOString()}]},tB);
ok('link de Space privado alheio nao anexa',
  !(await stateOf(tB)).posts.some(p=>p.spaceId==='sp_priv'));
// teto 10 oradores no sync do host
let sp4=(await stateOf(tA)).spaces.find(x=>x.id==='sp_v');
sp4.participants=[{userId:idA,id:idA,role:'host'},
  ...Array.from({length:12},(_,i)=>({userId:'fake'+i,id:'fake'+i,role:'speaker'}))];
await j('POST','/api/sync',{spaces:[sp4]},tA);
const sp5=(await stateOf(tA)).spaces.find(x=>x.id==='sp_v');
ok('teto 10 oradores',sp5.participants.filter(p=>p.role==='speaker').length===10);
// digitando DM
await j('POST','/api/sync',{conversations:[{id:'conv_v',participantIds:[idA,idB],
  messages:[{id:'m1',senderId:idA,text:'oi',createdAt:new Date().toISOString()}]}]},tA);
ok('typing POST ok',(await j('POST','/api/typing',{id:'conv_v'},tA)).status===200);
const ty=await j('GET','/api/typing?ids=conv_v',undefined,tB);
ok('outro ve digitando',ty.data.typing?.conv_v?.[0]?.userId===idA,JSON.stringify(ty.data));
ok('terceiro nao ve digitando',
  !(await j('GET','/api/typing?ids=conv_v',undefined,tC)).data.typing?.conv_v);
ok('typing fora da conversa 403',
  (await j('POST','/api/typing',{id:'conv_v'},tC)).status===403);
await j('POST','/api/typing',{id:'conv_v',typing:false},tA);
ok('typing para',!(await j('GET','/api/typing?ids=conv_v',undefined,tB)).data.typing?.conv_v);
// grupo: settings, adicionar, fixadas multiplas, desaparecer
const room=(await j('POST','/api/rooms',{kind:'group',name:'Grupo V',visibility:'public'},tA)).data.room;
ok('grupo criado',!!room.id);
ok('adicionar membro',(await j('POST',`/api/rooms/${room.id}/members`,{userId:idB},tA)).status===201);
ok('adicionar de novo 409',(await j('POST',`/api/rooms/${room.id}/members`,{userId:idB},tA)).status===409);
ok('settings tema+desaparecer admin',
  (await j('PATCH',`/api/rooms/${room.id}/settings`,{theme:'forest',disappearingSec:3600},tA)).status===200);
ok('settings tema nao-admin 403',
  (await j('PATCH',`/api/rooms/${room.id}/settings`,{theme:'sky'},tB)).status===403);
ok('silenciar proprio ok',
  (await j('PATCH',`/api/rooms/${room.id}/settings`,{muted:true},tB)).data.room.mutedByMe===true);
const m1=(await j('POST',`/api/rooms/${room.id}/messages`,{text:'um'},tA)).data.message;
const m2=(await j('POST',`/api/rooms/${room.id}/messages`,{text:'dois'},tB)).data.message;
ok('mensagem com expiresAt',!!m1.expiresAt);
await j('POST',`/api/rooms/${room.id}/pin`,{messageId:m1.id},tA);
await j('POST',`/api/rooms/${room.id}/pin`,{messageId:m2.id},tA);
let detail=(await j('GET',`/api/rooms/${room.id}`,undefined,tA)).data;
ok('2 fixadas',detail.room.pinnedMessages.length===2);
ok('tema no summary',detail.room.theme==='forest');
await j('DELETE',`/api/rooms/${room.id}/pin`,{messageId:m1.id},tA);
detail=(await j('GET',`/api/rooms/${room.id}`,undefined,tA)).data;
ok('desfixar uma mantem outra',detail.room.pinnedMessages.length===1&&
  detail.room.pinnedMessage.id===m2.id);
// expirada some na leitura
const msgs=await api.loadRoomMsgs(room.id);
msgs.push({id:'rm_exp',roomId:room.id,authorId:idA,kind:'text',text:'velha',
  at:new Date(Date.now()-7200e3).toISOString(),expiresAt:new Date(Date.now()-1000).toISOString(),reactions:{}});
const alive=await api.loadRoomMsgs(room.id);
ok('expirada removida',!alive.some(m=>m.id==='rm_exp'));
console.log(`\nvideo185: ${pass} ok, ${fail} falhas`);
process.exit(fail?1:0);
