// Harness local do Worker: v44 post de categoria.
// category/categoryFeed/sourceCredit so de conta oficial ou
// @italo (comum nao forja na criacao, edicao, comentario nem
// agendado; campo legado forjado nao sai no state), preferencia
// receiveCategoryContent (cadastro padrao true, endpoint
// /api/me/preferences, opt-out fora do state mas link direto
// abre, deslogado recebe), bannerDisabled no perfil (PATCH +
// sync + pubUser) e categoryInterests derivado de like/comentario.
// Sessao de @italo/oficial injetada direto no harness (oficial e
// travada sem login em producao; aqui prova a regra do autor).
// Rodar: node tests/category.mjs
import { ScorpState } from '../worker/src/index.js';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; console.log('FALHA ' + name + (extra ? ' — ' + extra : '')); }
};
const store = new Map([['db', {
  accounts: [
    { id: 'u_italo', username: 'italo', name: 'Ítalo', email: '',
      bio: '', avatar: '', banner: '' },
    { id: 'u_empresas', username: 'empresas', name: 'Scorp Empresas',
      email: '', bio: '', avatar: '', banner: '' },
  ],
  sessions: {}, uploads: {},
  state: { posts: [], followEdges: {}, users: [] },
  updatedAt: new Date().toISOString(),
}]]);
const ctx = { _init: null,
  blockConcurrencyWhile(fn) { this._init = fn(); },
  storage: {
    async get(key) {
      if (Array.isArray(key))
        return new Map(key.filter(k => store.has(k))
          .map(k => [k, store.get(k)]));
      return store.get(key);
    },
    async put(key, value) {
      if (key && typeof key === 'object')
        for (const [k, v] of Object.entries(key)) store.set(k, v);
      else store.set(key, value);
    },
    async delete(key) { for (const k of [].concat(key)) store.delete(k); },
  } };
const api = new ScorpState(ctx, {});
await ctx._init;
const j = async (method, p, body, token) => {
  const r = await api.fetch(new Request('http://local' + p, { method,
    headers: { 'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) }));
  let data = null; try { data = await r.json(); } catch {}
  return { status: r.status, data };
};
const sha256Hex = async (str) => {
  const d = await crypto.subtle.digest('SHA-256',
    new TextEncoder().encode(str));
  return [...new Uint8Array(d)]
    .map(b => b.toString(16).padStart(2, '0')).join('');
};
const injectSession = async (userId, token) => {
  api.db.sessions[await sha256Hex(token)] =
    { userId, createdAt: Date.now() };
  return token;
};
const postIn = (state, id) =>
  (state.posts || []).find(p => p.id === id);

ok('health version=56', (await j('GET', '/api/health')).data.version === 56);
const anon0 = (await j('GET', '/api/state')).data;
ok('state deslogado: currentUser null, categoryInterests []',
  anon0.currentUser === null &&
  Array.isArray(anon0.categoryInterests) &&
  anon0.categoryInterests.length === 0, JSON.stringify(anon0.currentUser));

// ---- cadastro + preferencia ----
const reg1 = await j('POST', '/api/auth/register', {
  username: 'catuser1', email: 'cat1@teste.local', password: 'segredo1',
  name: 'Cat Um', birthDate: '2000-01-01',
  receiveCategoryContent: false });
ok('cadastro aceita receiveCategoryContent=false',
  reg1.status === 200 && reg1.data.user.receiveCategoryContent === false &&
  reg1.data.user.bannerDisabled === false, JSON.stringify(reg1.data));
const u1 = reg1.data.user, t1 = reg1.data.token;
const reg2 = await j('POST', '/api/auth/register', {
  username: 'catuser2', email: 'cat2@teste.local', password: 'segredo2',
  name: 'Cat Dois', birthDate: '2000-01-01' });
ok('cadastro sem preferencia = true (padrao)',
  reg2.status === 200 && reg2.data.user.receiveCategoryContent === true,
  JSON.stringify(reg2.data));
const u2 = reg2.data.user, t2 = reg2.data.token;

ok('preferences sem login -> 401',
  (await j('POST', '/api/me/preferences',
    { receiveCategoryContent: true })).status === 401);
ok('preferences sem boolean -> 400',
  (await j('POST', '/api/me/preferences',
    { receiveCategoryContent: 'sim' }, t1)).status === 400);
const prefOn = await j('POST', '/api/me/preferences',
  { receiveCategoryContent: true }, t1);
ok('preferences liga (true) e devolve user',
  prefOn.status === 200 && prefOn.data.receiveCategoryContent === true &&
  prefOn.data.user.receiveCategoryContent === true,
  JSON.stringify(prefOn.data));
const prefOff = await j('PATCH', '/api/me/preferences',
  { receiveCategoryContent: false }, t1);
ok('preferences PATCH desliga e persiste na conta',
  prefOff.status === 200 && prefOff.data.receiveCategoryContent === false &&
  store.get('db').accounts.find(a => a.id === u1.id)
    .receiveCategoryContent === false, JSON.stringify(prefOff.data));
const state1 = (await j('GET', '/api/state', undefined, t1)).data;
ok('state.currentUser + users entregam a preferencia',
  state1.currentUser.id === u1.id &&
  state1.currentUser.receiveCategoryContent === false &&
  state1.users.find(u => u.id === u1.id).receiveCategoryContent === false);

// ---- @italo (admin) e oficial criam categoryFeed ----
const tItalo = await injectSession('u_italo', 'tok-italo-cat');
const noticias = api.db.accounts.find(a => a.username === 'scorpnoticias');
ok('oficial @scorpnoticias existe (v39)', !!noticias?.officialScorp);
const tOficial = await injectSession(noticias.id, 'tok-oficial-cat');

const mkPost = (id, authorId, extra = {}) => ({ id, authorId,
  content: 'post ' + id, text: 'post ' + id,
  createdAt: new Date().toISOString(), media: [], comments: [],
  likedByUserIds: [], ...extra });
const rItalo = await j('POST', '/api/posts', { posts: [
  mkPost('p_cat_italo', 'u_italo', { category: 'Esportes',
    categoryFeed: true, sourceCredit: 'Fonte: Agencia Teste' }),
  mkPost('p_cat_semfeed', 'u_italo', { category: 'Esportes',
    categoryFeed: false }),
  mkPost('p_feed_semcat', 'u_italo', { categoryFeed: true,
    sourceCredit: 'sem categoria' }),
] }, tItalo);
const pItalo = rItalo.data.posts.find(p => p.id === 'p_cat_italo');
ok('@italo cria categoryFeed com sourceCredit',
  rItalo.status === 200 && pItalo.category === 'Esportes' &&
  pItalo.categoryFeed === true &&
  pItalo.sourceCredit === 'Fonte: Agencia Teste',
  JSON.stringify(pItalo));
const pSemFeed = rItalo.data.posts.find(p => p.id === 'p_cat_semfeed');
ok('category sem categoryFeed fica categorizado fora do feed',
  pSemFeed.category === 'Esportes' && pSemFeed.categoryFeed === false &&
  pSemFeed.sourceCredit === null, JSON.stringify(pSemFeed));
const pSemCat = rItalo.data.posts.find(p => p.id === 'p_feed_semcat');
ok('categoryFeed sem category e rebaixado p/ false',
  pSemCat.category === null && pSemCat.categoryFeed === false,
  JSON.stringify(pSemCat));

const rOficial = await j('POST', '/api/posts', { posts: [
  mkPost('p_cat_oficial', noticias.id, { category: 'Notícias',
    categoryFeed: true, sourceCredit: 'Redação Scorp' }),
] }, tOficial);
const pOficial = rOficial.data.posts.find(p => p.id === 'p_cat_oficial');
ok('oficial cria categoryFeed com sourceCredit',
  rOficial.status === 200 && pOficial.category === 'Notícias' &&
  pOficial.categoryFeed === true &&
  pOficial.sourceCredit === 'Redação Scorp', JSON.stringify(pOficial));

// ---- comum nao forja ----
const rForge = await j('POST', '/api/posts', { posts: [
  mkPost('p_forge', u2.id, { category: 'Esportes', categoryFeed: true,
    sourceCredit: 'forjado' }),
] }, t2);
const pForge = rForge.data.posts.find(p => p.id === 'p_forge');
ok('comum nao forja na criacao (post entra sem categoria)',
  rForge.status === 200 && pForge.category === null &&
  pForge.categoryFeed === false && pForge.sourceCredit === null,
  JSON.stringify(pForge));
await j('PUT', '/api/state', { posts: [
  mkPost('p_forge', u2.id, { category: 'Esportes', categoryFeed: true,
    sourceCredit: 'forjado na edicao' }),
] }, t2);
const storedForge = api.db.state.posts.find(p => p.id === 'p_forge');
ok('comum nao forja editando o proprio post',
  !storedForge.category && !storedForge.categoryFeed &&
  !storedForge.sourceCredit, JSON.stringify(storedForge));
await j('PUT', '/api/state', {
  scheduledPosts: [{ id: 'sch_forge', userId: u2.id, content: 'x',
    category: 'Esportes', categoryFeed: true, sourceCredit: 'f' }],
}, t2);
const state2 = (await j('GET', '/api/state', undefined, t2)).data;
const schForge = (state2.scheduledPosts || [])
  .find(p => p.id === 'sch_forge');
ok('comum nao forja em agendado',
  !!schForge && !schForge.category && !schForge.categoryFeed &&
  !schForge.sourceCredit, JSON.stringify(schForge));

// campo legado forjado direto no banco nao sai como categoria
api.db.state.posts.push(mkPost('p_legado_forge', u2.id,
  { category: 'Esportes', categoryFeed: true, sourceCredit: 'velho' }));
const anonState = (await j('GET', '/api/state')).data;
const pLegado = postIn(anonState, 'p_legado_forge');
ok('legado forjado de comum sai suprimido no state',
  !!pLegado && pLegado.category === null &&
  pLegado.categoryFeed === false && pLegado.sourceCredit === null,
  JSON.stringify(pLegado));

// ---- opt-out no servidor ----
ok('deslogado recebe categoryFeed',
  !!postIn(anonState, 'p_cat_italo') &&
  !!postIn(anonState, 'p_cat_oficial'));
ok('quem aceita (padrao) recebe categoryFeed',
  !!postIn(state2, 'p_cat_italo') && !!postIn(state2, 'p_cat_oficial'));
const stateOff = (await j('GET', '/api/state', undefined, t1)).data;
ok('opt-out nao recebe categoryFeed alheio no state',
  !postIn(stateOff, 'p_cat_italo') && !postIn(stateOff, 'p_cat_oficial'),
  JSON.stringify((stateOff.posts || []).map(p => p.id)));
ok('opt-out segue recebendo categorizado sem feed e post comum',
  !!postIn(stateOff, 'p_cat_semfeed') && !!postIn(stateOff, 'p_forge'));
const direct = await j('GET', '/api/posts/p_cat_italo', undefined, t1);
ok('link direto do categoryFeed abre p/ opt-out, com campos',
  direct.status === 200 && direct.data.post.category === 'Esportes' &&
  direct.data.post.categoryFeed === true &&
  direct.data.post.sourceCredit === 'Fonte: Agencia Teste',
  JSON.stringify(direct.data));
await j('POST', '/api/me/preferences',
  { receiveCategoryContent: false }, tItalo);
const stateItaloOff = (await j('GET', '/api/state', undefined, tItalo)).data;
ok('autor opt-out segue vendo o proprio categoryFeed',
  !!postIn(stateItaloOff, 'p_cat_italo') &&
  !postIn(stateItaloOff, 'p_cat_oficial'));
await j('POST', '/api/me/preferences',
  { receiveCategoryContent: true }, tItalo);

// ---- bannerDisabled ----
const patchBanner = await j('PATCH', '/api/auth/profile',
  { bannerDisabled: true }, t2);
ok('PATCH profile aceita bannerDisabled e pubUser entrega',
  patchBanner.status === 200 &&
  patchBanner.data.user.bannerDisabled === true,
  JSON.stringify(patchBanner.data));
const byHandle = await j('GET', '/api/users/by-handle/catuser2');
ok('by-handle entrega bannerDisabled persistido',
  byHandle.data.user.bannerDisabled === true &&
  store.get('db').accounts.find(a => a.id === u2.id)
    .bannerDisabled === true, JSON.stringify(byHandle.data.user));
await j('PUT', '/api/state',
  { users: [{ id: u2.id, username: 'catuser2', bannerDisabled: false,
      receiveCategoryContent: false }] }, t2);
const stateSync = (await j('GET', '/api/state', undefined, t2)).data;
ok('sync de perfil atualiza bannerDisabled/preferencia na conta',
  stateSync.currentUser.bannerDisabled === false &&
  stateSync.currentUser.receiveCategoryContent === false &&
  store.get('db').accounts.find(a => a.id === u2.id)
    .bannerDisabled === false, JSON.stringify(stateSync.currentUser));
await j('POST', '/api/me/preferences',
  { receiveCategoryContent: true }, t2);

// ---- interesses: like + comentario ----
await j('POST', '/api/posts/p_cat_italo/interact',
  { kind: 'like', active: true }, t2);
await j('POST', '/api/posts/p_cat_oficial/interact',
  { kind: 'like', active: true }, t2);
await j('PUT', '/api/state', { posts: [{ id: 'p_cat_italo',
  authorId: 'u_italo', comments: [{ id: 'cm_cat_1', authorId: u2.id,
    text: 'boa', category: 'Forged', categoryFeed: true,
    sourceCredit: 'x' }] }] }, t2);
const stateInt = (await j('GET', '/api/state', undefined, t2)).data;
const cm = postIn(stateInt, 'p_cat_italo').comments
  .find(c => c.id === 'cm_cat_1');
ok('comentario nao carrega categoria forjada',
  !!cm && !('category' in cm) && !('categoryFeed' in cm) &&
  !('sourceCredit' in cm), JSON.stringify(cm));
ok('categoryInterests de like+comentario, ordenado por score',
  JSON.stringify(stateInt.categoryInterests) === JSON.stringify([
    { category: 'Esportes', likes: 1, comments: 1, score: 3 },
    { category: 'Notícias', likes: 1, comments: 0, score: 1 }]),
  JSON.stringify(stateInt.categoryInterests));
await j('POST', '/api/posts/p_cat_italo/interact',
  { kind: 'like', active: false }, t2);
const stateInt2 = (await j('GET', '/api/state', undefined, t2)).data;
ok('descurtir recalcula o interesse (derivado, sem tabela)',
  stateInt2.categoryInterests[0].category === 'Esportes' &&
  stateInt2.categoryInterests[0].likes === 0 &&
  stateInt2.categoryInterests[0].score === 2,
  JSON.stringify(stateInt2.categoryInterests));

// ---- correcao 30/12: pais/tema sem campo = sem identidade ----
const brasil = api.db.accounts.find(a => a.username === 'scorpbrasil');
const china = api.db.accounts.find(a => a.username === 'scorpchina');
const sAcc = api.db.accounts.find(a => a.username === 's');
ok('@scorpbrasil/@scorpchina/@s existem e afiliacao certa',
  !!brasil?.officialScorp && brasil.affiliatedTo === 's' &&
  !!china?.officialScorp && china.affiliatedTo === 's' && !!sAcc,
  JSON.stringify([brasil?.affiliatedTo, china?.affiliatedTo]));
const tBrasil = await injectSession(brasil.id, 'tok-brasil-cat');
const rBrasil = await j('POST', '/api/posts', { posts: [
  mkPost('p_brasil_semcampo', brasil.id,
    { media: [{ type: 'video', url: 'https://x/v.mp4' }] }),
  mkPost('p_brasil_reply', brasil.id, { replyToId: 'p_cat_italo' }),
] }, tBrasil);
const pBrasil = rBrasil.data.posts.find(p => p.id === 'p_brasil_semcampo');
ok('video @scorpbrasil sem category sai category=brasil+categoryFeed',
  pBrasil.category === 'brasil' && pBrasil.categoryFeed === true,
  JSON.stringify(pBrasil));
const pBrasilReply = rBrasil.data.posts.find(p => p.id === 'p_brasil_reply');
ok('resposta de pais/tema nao vira categoryFeed (so topo)',
  pBrasilReply.categoryFeed === false, JSON.stringify(pBrasilReply));
// legado no banco (sem campo) tambem sai marcado na leitura
api.db.state.posts.push(mkPost('p_china_legado', china.id,
  { media: [{ type: 'video', url: 'https://x/c.mp4' }] }));
api.db.state.posts.push(mkPost('p_s_normal', sAcc.id));
const anon2 = (await j('GET', '/api/state')).data;
const pChina = postIn(anon2, 'p_china_legado');
ok('legado @scorpchina sai category=china+categoryFeed no state',
  pChina.category === 'china' && pChina.categoryFeed === true,
  JSON.stringify(pChina));
const pS = postIn(anon2, 'p_s_normal');
ok('@s segue normal (sem categoria forcada)',
  pS.category === null && pS.categoryFeed === false,
  JSON.stringify(pS));
await j('POST', '/api/me/preferences',
  { receiveCategoryContent: false }, t1);
const stateOff2 = (await j('GET', '/api/state', undefined, t1)).data;
ok('opt-out nao recebe pais/tema sem campo; @s continua',
  !postIn(stateOff2, 'p_brasil_semcampo') &&
  !postIn(stateOff2, 'p_china_legado') &&
  !!postIn(stateOff2, 'p_s_normal'),
  JSON.stringify((stateOff2.posts || []).map(p => p.id)));

console.log(`\ncategory: ${pass} passaram, ${fail} falharam`);
process.exit(fail ? 1 : 0);
