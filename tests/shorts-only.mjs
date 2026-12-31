// v58: shortsOnly (so nos Curtos, fora do feed) so de conta
// oficial/@italo, como category: comum nao forja (criacao,
// edicao, agendado, comentario, legado no banco), oficial/@italo
// mantem, state deslogado e share /p/ entregam o campo, seed de
// categoria aceita 6o elemento opcional na tupla.
// Rodar: node tests/shorts-only.mjs
import { ScorpState, applyCategorySeedPosts } from '../worker/src/index.js';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; console.log('FALHA ' + name + (extra ? ' — ' + extra : '')); }
};
const store = new Map([['db', {
  accounts: [
    { id: 'u_italo', username: 'italo', name: 'Ítalo', email: '',
      bio: '', avatar: '', banner: '' },
    { id: 'u_br', username: 'scorpbrasil', name: 'Scorp Brasil',
      email: '', bio: '', avatar: '', banner: '',
      officialScorp: true, affiliatedTo: 's' },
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
const postIn = (state, id) => (state.posts || []).find(p => p.id === id);
const mkPost = (id, authorId, extra = {}) => ({ id, authorId,
  content: 'post ' + id, text: 'post ' + id,
  createdAt: new Date().toISOString(),
  media: [{ type: 'video', url: 'https://x/' + id + '.mp4' }],
  comments: [], likedByUserIds: [], ...extra });

ok('health version=58', (await j('GET', '/api/health')).data.version === 58);

// ---- oficial e @italo mantem shortsOnly ----
const brasil = api.db.accounts.find(a => a.username === 'scorpbrasil');
const tBrasil = await injectSession(brasil.id, 'tok-brasil-shorts');
const tItalo = await injectSession('u_italo', 'tok-italo-shorts');
const rOficial = await j('POST', '/api/posts', { posts: [
  mkPost('p_shorts_oficial', brasil.id, { shortsOnly: true }),
  mkPost('p_feed_oficial', brasil.id, {}),
  mkPost('p_shorts_reply', brasil.id,
    { shortsOnly: true, replyToId: 'p_shorts_oficial' }),
] }, tBrasil);
const pOficial = rOficial.data.posts.find(p => p.id === 'p_shorts_oficial');
ok('oficial cria shortsOnly=true (categoryFeed derivado junto)',
  rOficial.status === 200 && pOficial.shortsOnly === true &&
  pOficial.category === 'brasil' && pOficial.categoryFeed === true,
  JSON.stringify(pOficial));
const pFeed = rOficial.data.posts.find(p => p.id === 'p_feed_oficial');
ok('oficial sem o campo = shortsOnly=false (feed + Curtos)',
  pFeed.shortsOnly === false, JSON.stringify(pFeed));
const pReply = rOficial.data.posts.find(p => p.id === 'p_shorts_reply');
ok('resposta nunca e shortsOnly',
  pReply.shortsOnly === false, JSON.stringify(pReply));
const rItalo = await j('POST', '/api/posts', { posts: [
  mkPost('p_shorts_italo', 'u_italo', { shortsOnly: true }),
] }, tItalo);
ok('@italo cria shortsOnly=true',
  rItalo.data.posts.find(p => p.id === 'p_shorts_italo').shortsOnly === true,
  JSON.stringify(rItalo.data.posts));

// edicao do autor sem o campo (sync antigo) preserva o shortsOnly
await j('PUT', '/api/state', { posts: [
  mkPost('p_shorts_oficial', brasil.id, { content: 'editado' }),
] }, tBrasil);
ok('edicao sem o campo preserva shortsOnly gravado',
  api.db.state.posts.find(p => p.id === 'p_shorts_oficial')
    .shortsOnly === true);

// ---- comum nao forja ----
const reg = await j('POST', '/api/auth/register', {
  username: 'shortsuser', email: 'shorts@teste.local',
  password: 'segredo1', name: 'Shorts Um', birthDate: '2000-01-01' });
const u1 = reg.data.user, t1 = reg.data.token;
const rForge = await j('POST', '/api/posts', { posts: [
  mkPost('p_shorts_forge', u1.id, { shortsOnly: true }),
] }, t1);
const pForge = rForge.data.posts.find(p => p.id === 'p_shorts_forge');
ok('comum nao forja na criacao (entra shortsOnly=false)',
  rForge.status === 200 && pForge.shortsOnly === false,
  JSON.stringify(pForge));
await j('PUT', '/api/state', { posts: [
  mkPost('p_shorts_forge', u1.id, { shortsOnly: true }),
] }, t1);
ok('comum nao forja editando o proprio post',
  !api.db.state.posts.find(p => p.id === 'p_shorts_forge').shortsOnly);
await j('PUT', '/api/state', {
  scheduledPosts: [{ id: 'sch_shorts_forge', userId: u1.id,
    content: 'x', shortsOnly: true }],
}, t1);
const state1 = (await j('GET', '/api/state', undefined, t1)).data;
ok('comum nao forja em agendado',
  !(state1.scheduledPosts || [])
    .find(p => p.id === 'sch_shorts_forge')?.shortsOnly,
  JSON.stringify(state1.scheduledPosts));
// legado forjado direto no banco sai suprimido na leitura
api.db.state.posts.push(mkPost('p_shorts_legado', u1.id,
  { shortsOnly: true }));

// ---- state deslogado entrega shortsOnly ----
const anon = (await j('GET', '/api/state')).data;
ok('state deslogado: oficial shortsOnly=true, feed=false',
  postIn(anon, 'p_shorts_oficial')?.shortsOnly === true &&
  postIn(anon, 'p_feed_oficial')?.shortsOnly === false &&
  postIn(anon, 'p_shorts_italo')?.shortsOnly === true,
  JSON.stringify(postIn(anon, 'p_shorts_oficial')));
ok('state deslogado: legado forjado de comum sai false',
  postIn(anon, 'p_shorts_legado')?.shortsOnly === false,
  JSON.stringify(postIn(anon, 'p_shorts_legado')));

// detalhe direto e share /p/ preservam
const direct = await j('GET', '/api/posts/p_shorts_oficial');
ok('detalhe direto abre com shortsOnly=true',
  direct.status === 200 && direct.data.post.shortsOnly === true,
  JSON.stringify(direct.data));
const share = await j('GET', '/api/share/post/p_shorts_oficial');
ok('share /p/ entrega shortsOnly=true sem identidade',
  share.status === 200 && share.data.post.shortsOnly === true &&
  share.data.post.author === null, JSON.stringify(share.data));
const shareFeed = await j('GET', '/api/share/post/p_feed_oficial');
ok('share /p/ de post de feed = shortsOnly=false',
  shareFeed.data.post.shortsOnly === false, JSON.stringify(shareFeed.data));

// comentario nao carrega shortsOnly
await j('PUT', '/api/state', { posts: [{ id: 'p_shorts_oficial',
  authorId: brasil.id, comments: [{ id: 'cm_shorts_1', authorId: u1.id,
    text: 'boa', shortsOnly: true }] }] }, t1);
const stateCm = (await j('GET', '/api/state', undefined, t1)).data;
const cm = postIn(stateCm, 'p_shorts_oficial').comments
  .find(c => c.id === 'cm_shorts_1');
ok('comentario nao carrega shortsOnly',
  !!cm && !('shortsOnly' in cm), JSON.stringify(cm));

// ---- seed: 6o elemento opcional da tupla ----
const seedDb = {
  accounts: [{ id: 'u_br2', username: 'scorpbrasil',
    officialScorp: true, affiliatedTo: 's' }],
  state: { posts: [] },
};
const changed = applyCategorySeedPosts(seedDb, [[
  'categorySeedTesteShorts', [
    ['p_seed_curtos', 'scorpbrasil', 'so curtos',
     'https://x/a.mp4', '2026-12-30T20:00:00.000Z', true],
    ['p_seed_feed', 'scorpbrasil', 'feed e curtos',
     'https://x/b.mp4', '2026-12-30T19:59:00.000Z'],
    ['p_seed_false', 'scorpbrasil', 'false explicito',
     'https://x/c.mp4', '2026-12-30T19:58:00.000Z', false],
  ]]]);
const seedById = (id) => seedDb.state.posts.find(p => p.id === id);
ok('seed com 6o elemento true nasce shortsOnly + categoryFeed',
  changed === true && seedById('p_seed_curtos')?.shortsOnly === true &&
  seedById('p_seed_curtos')?.category === 'brasil' &&
  seedById('p_seed_curtos')?.categoryFeed === true,
  JSON.stringify(seedById('p_seed_curtos')));
ok('seed sem 6o elemento (ou false) nasce shortsOnly=false',
  seedById('p_seed_feed')?.shortsOnly === false &&
  seedById('p_seed_false')?.shortsOnly === false,
  JSON.stringify(seedDb.state.posts.map(p => [p.id, p.shortsOnly])));
ok('seed repetido nao duplica (flag de semeadura unica)',
  applyCategorySeedPosts(seedDb, [[
    'categorySeedTesteShorts', [
      ['p_seed_curtos', 'scorpbrasil', 'so curtos',
       'https://x/a.mp4', '2026-12-30T20:00:00.000Z', true]]]]) === false &&
  seedDb.state.posts.length === 3);

console.log(`\nshorts-only: ${pass} passaram, ${fail} falharam`);
process.exit(fail ? 1 : 0);
