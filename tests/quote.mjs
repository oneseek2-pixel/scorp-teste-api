// v47: citar publicacao com video. quotedPostId (site) e
// quotePostId (app) unificados e validados no servidor.
// Rodar: node tests/quote.mjs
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
const postIn=(st,id)=>(st.posts||[]).find(p=>p.id===id);
ok('health version=50',(await j('GET','/api/health')).data.version===50);
const A=await reg('quote_a'),B=await reg('quote_b');
const [tA,tB]=[A.data.token,B.data.token];
const [idA,idB]=[A.data.user.id,B.data.user.id];
const now=()=>new Date().toISOString();
await j('POST','/api/posts',{posts:[{id:'p_video',authorId:idA,content:'video original',
  createdAt:now(),media:[{type:'video',url:'/api/uploads/vid1'}],comments:[]}]},tA);
// site: quotedPostId
await j('POST','/api/posts',{posts:[{id:'p_quote_site',authorId:idB,content:'olha isso',
  quotedPostId:'p_video',createdAt:now(),media:[],comments:[]}]},tB);
let q=postIn(await stateOf(tB),'p_quote_site');
ok('site quotedPostId persiste + quotePostId igual',
  q?.quotedPostId==='p_video'&&q?.quotePostId==='p_video',JSON.stringify(q));
// app: quotePostId, so citacao sem texto
await j('POST','/api/posts',{posts:[{id:'p_quote_app',authorId:idB,content:'',
  quotePostId:'p_video',createdAt:now(),media:[],comments:[]}]},tB);
q=postIn(await stateOf(tB),'p_quote_app');
ok('app quotePostId persiste + quotedPostId igual (sem texto)',
  q?.quotedPostId==='p_video'&&q?.quotePostId==='p_video',JSON.stringify(q));
// invalida / proprio / inexistente: post entra, citacao sai
await j('POST','/api/posts',{posts:[
  {id:'p_quote_fake',authorId:idB,content:'x',quotedPostId:'nao_existe',createdAt:now(),media:[],comments:[]},
  {id:'p_quote_self',authorId:idB,content:'x',quotedPostId:'p_quote_self',createdAt:now(),media:[],comments:[]},
]},tB);
const st=await stateOf(tB);
ok('citacao inexistente removida, post fica',
  !!postIn(st,'p_quote_fake')&&!postIn(st,'p_quote_fake').quotedPostId);
ok('auto-citacao removida, post fica',
  !!postIn(st,'p_quote_self')&&!postIn(st,'p_quote_self').quotedPostId);
// edicao nao troca a citacao
const edited={...postIn(st,'p_quote_site'),content:'editado',quotedPostId:'p_quote_app',quotePostId:'p_quote_app'};
await j('POST','/api/sync',{posts:[edited]},tB);
q=postIn(await stateOf(tB),'p_quote_site');
ok('citacao imutavel na edicao',q?.quotedPostId==='p_video',JSON.stringify(q));
// deslogado ve a citacao (feed publico)
q=postIn((await j('GET','/api/state')).data,'p_quote_site');
ok('deslogado recebe quotedPostId',q?.quotedPostId==='p_video');
console.log(`\nquote: ${pass} ok, ${fail} falhas`);
process.exit(fail?1:0);
