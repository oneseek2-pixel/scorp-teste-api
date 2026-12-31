// v82: seed virtual (fora do banco), materializa na interacao,
// state paginado nos Curtos, /api/posts/page shorts/feed.
// Rodar: node tests/seed-virtual-paginacao.mjs
import { ScorpState, seedPostFromTuple } from '../worker/src/index.js';
let pass=0, fail=0;
const ok=(n,c,e='')=>{ if(c){pass++;console.log('  ok  '+n);} else {fail++;console.log('FALHA '+n+(e?' — '+e:''));} };
const officials=['scorpbrasil','scorpmemes','scorpmusica','scorpnoticias','scorpesportes','scorpgames','scorpcinema','scorpculinaria','scorpviagens','scorppodcasts','s','empresas'];
const accounts=[{id:'u_italo',username:'italo',name:'Ítalo',email:'',bio:'',avatar:'',banner:''},
 ...officials.map(h=>({id:'u_'+h,username:h,name:h,email:'',bio:'',avatar:'',banner:'',officialScorp:true,affiliatedTo:'s'}))];
// banco "antigo" v81: um seed interagido materializado + flag antiga
const store=new Map([['db',{accounts,sessions:{},uploads:{},
  categorySeed20261231x:true,
  state:{posts:[{id:'p_cat_20261231_k0001',authorId:'u_scorpbrasil',content:'seed interagido',shortsOnly:true,
    media:[{type:'video',url:'https://x/v.mp4'}],createdAt:'2026-12-31T00:00:00.000Z',
    likesCount:1,likedByUserIds:['u_italo'],repostedByUserIds:[],bookmarkedByUserIds:[],viewedByUserIds:[],comments:[]}],
    followEdges:{},users:[]},
  updatedAt:new Date().toISOString()}]]);
const ctx={_init:null,blockConcurrencyWhile(fn){this._init=fn();},
  storage:{async get(k){return Array.isArray(k)?new Map(k.filter(x=>store.has(x)).map(x=>[x,store.get(x)])):store.get(k);},
    async put(k,v){ if(k&&typeof k==='object') for(const [a,b] of Object.entries(k)) store.set(a,b); else store.set(k,v); },
    async delete(k){ for(const x of [].concat(k)) store.delete(x); }}};
const api=new ScorpState(ctx,{}); await ctx._init;
const j=async(method,p,body,token)=>{ const r=await api.fetch(new Request('http://local'+p,{method,
  headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},
  body:body===undefined?undefined:JSON.stringify(body)}));
  let data=null; try{data=await r.json();}catch{} return {status:r.status,data}; };
const sha=async s=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s)))].map(b=>b.toString(16).padStart(2,'0')).join('');
api.db.sessions[await sha('tok-italo')]={userId:'u_italo',createdAt:Date.now()};

const health=(await j('GET','/api/health')).data;
ok('health v82',health.version===82,JSON.stringify(health));
ok('health posts>1400 virtuais',health.posts>1400,'posts='+health.posts);
ok('health shorts>1200',health.shorts>1200,'shorts='+health.shorts);
ok('dbPosts pequeno (seed fora do banco)',health.dbPosts<=5,'dbPosts='+health.dbPosts);
ok('flag antiga apagada (rollback re-semeia)',!('categorySeed20261231x' in api.db));
ok('seed interagido preservado no banco',api.db.state.posts.some(p=>p.id==='p_cat_20261231_k0001'));

const st=(await j('GET','/api/state')).data;
ok('state sem parametro = tudo (compat)',st.posts.length>1400,'n='+st.posts.length);
const stp=(await j('GET','/api/state?shortsLimit=50&shortsSeed=abc')).data;
const shortsInState=stp.posts.filter(p=>p.shortsOnly);
ok('state paginado: 50 curtos',shortsInState.length===50,'n='+shortsInState.length);
ok('state paginado: feed inteiro junto',stp.posts.some(p=>!p.shortsOnly));
ok('postsPage total/next',stp.postsPage && stp.postsPage.shortsTotal>1200 && stp.postsPage.shortsNextOffset===50,JSON.stringify(stp.postsPage));
const stp2=(await j('GET','/api/state?shortsLimit=50&shortsOffset=50&shortsSeed=abc')).data;
const ids1=new Set(shortsInState.map(p=>p.id));
ok('pagina 2 sem repetir pagina 1',stp2.posts.filter(p=>p.shortsOnly).every(p=>!ids1.has(p.id)));

const page=(await j('GET','/api/posts/page?kind=shorts&limit=30&seed=abc')).data;
ok('page shorts 30',page.posts.length===30 && page.total>1200 && page.nextOffset===30,JSON.stringify({n:page.posts.length,total:page.total}));
ok('page shorts so shortsOnly video',page.posts.every(p=>p.shortsOnly && p.media?.[0]?.type==='video'));
const pageFeed=(await j('GET','/api/posts/page?kind=feed&limit=30')).data;
ok('page feed sem shortsOnly',pageFeed.posts.every(p=>!p.shortsOnly),'total='+pageFeed.total);
// mesma seed = mesma ordem; seed diferente = ordem diferente
const pageB=(await j('GET','/api/posts/page?kind=shorts&limit=30&seed=abc')).data;
ok('seed estavel',page.posts[0].id===pageB.posts[0].id);
const pageC=(await j('GET','/api/posts/page?kind=shorts&limit=30&seed=xyz')).data;
ok('seed diferente embaralha',page.posts.map(p=>p.id).join()!==pageC.posts.map(p=>p.id).join());

// detalhe/share de seed virtual
const someShort=page.posts[5];
const det=(await j('GET','/api/posts/'+someShort.id)).data;
ok('GET post seed virtual',det.post && det.post.id===someShort.id);
const share=(await j('GET','/api/share/post/'+someShort.id)).data;
ok('share seed virtual',share.ok && share.post.media[0].url.startsWith('http'));
// like materializa
const before=api.db.state.posts.length;
const like=await j('POST',`/api/posts/${someShort.id}/interact`,{kind:'like',active:true},'tok-italo');
ok('like em seed virtual',like.status===200 && like.data.count===1,JSON.stringify(like.data));
ok('materializou no banco',api.db.state.posts.length===before+1 && api.db.state.posts.some(p=>p.id===someShort.id));
// view materializa outro
const other=page.posts[6];
const views=await j('POST','/api/posts/views',{ids:[other.id],sessionId:'sessao-teste-123'});
ok('view em seed virtual conta',views.data.views[other.id]===1,JSON.stringify(views.data));
ok('view materializou',api.db.state.posts.some(p=>p.id===other.id));
// comentario via sync materializa
const third=page.posts[7];
const sync=await j('POST','/api/sync',{posts:[{...third,comments:[{id:'cm1',authorId:'u_italo',content:'oi',createdAt:new Date().toISOString()}]}]},'tok-italo');
const det3=(await j('GET','/api/posts/'+third.id)).data;
ok('comentario sync em seed virtual',sync.status===200 && (det3.post.comments||[]).some(c=>c.id==='cm1'),JSON.stringify(det3.post?.comments));
// save persiste db pequeno
await api.save();
const saved=store.get('db');
ok('db persistido pequeno',JSON.stringify(saved).length<200000,'bytes='+JSON.stringify(saved).length);
ok('persistError null',api.persistError===null,String(api.persistError));
const ghPost=seedPostFromTuple(api.db,['p_teste_gh','scorpmemes','titulo','gh:videos-5000-b/123456','2026-12-31T00:00:00.000Z',true,true]);
ok('gh: expande video+poster',ghPost.media[0].url==='https://github.com/oneseek2-pixel/scorp-rn/releases/download/videos-5000-b/123456.mp4' && ghPost.media[0].poster.endsWith('/123456.jpg'),JSON.stringify(ghPost.media));
console.log(`\n${pass} ok, ${fail} falha`);
process.exit(fail?1:0);
