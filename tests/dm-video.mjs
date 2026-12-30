// Harness local do Worker: v41 apagar DM p/ os dois + link de
// video da Scorp em post/comentario + dmBackgrounds por dono.
// DELETE /api/dm/messages: so remetente, tombstone anti-
// ressurreicao no mergeSync/stateFor, idempotente.
// Post novo com scorpx.pages.dev / scorp-teste.pages.dev /
// #/curtos/<id> / #/post/<id> de video visivel ganha
// media=[video original] + originalPostId/originalAuthorId.
// Rodar: node tests/dm-video.mjs
import { ScorpState } from '../worker/src/index.js';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; console.log('FALHA ' + name + (extra ? ' — ' + extra : '')); }
};
const store = new Map([['db', {
  accounts: [{ id: 'u_italo', username: 'italo', name: 'Ítalo',
    email: '', bio: '', avatar: '', banner: '' }],
  sessions: {}, uploads: {}, state: { posts: [], users: [], followEdges: {} },
  updatedAt: new Date().toISOString(),
}]]);
const ctx = { _init: null,
  blockConcurrencyWhile(fn) { this._init = fn(); },
  storage: {
    async get(key) {
      if (Array.isArray(key))
        return new Map(key.filter(k => store.has(k)).map(k => [k, store.get(k)]));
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
const reg = (u) => j('POST', '/api/auth/register', { name: u, username: u,
  email: u + '@exemplo.com', birthDate: '1990-01-01', password: 'segredo1' });
const stateOf = async (tok) => (await j('GET', '/api/state', undefined, tok)).data;
const convOf = (st, id) => (st.conversations || []).find(c => c.id === id);
const postOf = (st, id) => (st.posts || []).find(p => p.id === id);

const health = await j('GET', '/api/health');
ok('health version=50', health.data.version === 50, JSON.stringify(health.data));
const a = await reg('ana_dm'), b = await reg('bia_dm'), c = await reg('cida_dm');
ok('cadastros ok', [a, b, c].every(x => x.status === 200));
const tokA = a.data.token, tokB = b.data.token, tokC = c.data.token;
const idA = a.data.user.id, idB = b.data.user.id;

// ---- DM: apagar propria some p/ os dois ----
const msg = (id, senderId, text) => ({ id, senderId, text,
  createdAt: new Date().toISOString() });
await j('POST', '/api/sync', { conversations: [{
  id: 'conv_dm1', participantIds: [idA, idB],
  messages: [msg('m_dm1', idA, 'segredo apagavel'),
    msg('m_dm2', idA, 'fica essa')] }] }, tokA);
await j('POST', '/api/sync', { conversations: [{
  id: 'conv_dm1', participantIds: [idA, idB],
  messages: [msg('m_dm1', idA, 'segredo apagavel'),
    msg('m_dm2', idA, 'fica essa'), msg('m_dm3', idB, 'resposta da bia')] }] }, tokB);
ok('DM montada p/ os dois',
  convOf(await stateOf(tokB), 'conv_dm1')?.messages.length === 3);

ok('DELETE sem login -> 401', (await j('DELETE', '/api/dm/messages',
  { conversationId: 'conv_dm1', messageId: 'm_dm1' })).status === 401);
ok('DELETE sem ids -> 400', (await j('DELETE', '/api/dm/messages',
  {}, tokA)).status === 400);
ok('DELETE conversa inexistente -> 404', (await j('DELETE',
  '/api/dm/messages', { conversationId: 'nada', messageId: 'm_dm1' },
  tokA)).status === 404);
ok('DELETE nao-participante -> 404 (nao vaza)', (await j('DELETE',
  '/api/dm/messages', { conversationId: 'conv_dm1', messageId: 'm_dm1' },
  tokC)).status === 404);
ok('DELETE mensagem alheia -> 403', (await j('DELETE', '/api/dm/messages',
  { conversationId: 'conv_dm1', messageId: 'm_dm3' }, tokA)).status === 403);
ok('DELETE mensagem inexistente -> 404', (await j('DELETE',
  '/api/dm/messages', { conversationId: 'conv_dm1', messageId: 'm_nada' },
  tokA)).status === 404);

const del = await j('DELETE', '/api/dm/messages',
  { conversationId: 'conv_dm1', messageId: 'm_dm1' }, tokA);
ok('DELETE propria -> 200 deleted', del.status === 200 &&
  del.data.ok === true && del.data.deleted === true, JSON.stringify(del.data));
const stA = await stateOf(tokA), stB = await stateOf(tokB);
ok('some p/ quem apagou e p/ o outro, resto fica',
  !convOf(stA, 'conv_dm1').messages.some(m => m.id === 'm_dm1') &&
  !convOf(stB, 'conv_dm1').messages.some(m => m.id === 'm_dm1') &&
  convOf(stB, 'conv_dm1').messages.length === 2 &&
  !JSON.stringify(stB.conversations).includes('segredo apagavel'));
ok('tombstone sai no state dos dois (purga de cache)',
  stA.deletedMessageIds.includes('m_dm1') &&
  stB.deletedMessageIds.includes('m_dm1') &&
  convOf(stB, 'conv_dm1').deletedMessageIds.includes('m_dm1'));
ok('tombstone nao vaza p/ terceiro',
  !(await stateOf(tokC)).deletedMessageIds.includes('m_dm1'));
ok('persistiu tombstone + remocao',
  store.get('db').state.deletedMessageIds.includes('m_dm1') &&
  !store.get('db').state.conversations.find(x => x.id === 'conv_dm1')
    .messages.some(m => m.id === 'm_dm1'));

const del2 = await j('DELETE', '/api/dm/messages',
  { conversationId: 'conv_dm1', messageId: 'm_dm1' }, tokA);
ok('DELETE de novo -> 200 alreadyDeleted (idempotente)',
  del2.status === 200 && del2.data.alreadyDeleted === true);

// Ressurreicao: remetente sincroniza cache velho com a apagada.
await j('POST', '/api/sync', { conversations: [{
  id: 'conv_dm1', participantIds: [idA, idB],
  messages: [msg('m_dm1', idA, 'segredo apagavel'),
    msg('m_dm2', idA, 'fica essa'), msg('m_dm3', idB, 'resposta da bia')] }] }, tokA);
await j('POST', '/api/sync', { conversations: [{
  id: 'conv_dm1', participantIds: [idA, idB],
  messages: [msg('m_dm1', idA, 'segredo apagavel')] }] }, tokB);
const stB2 = await stateOf(tokB);
ok('ressurreicao via sync bloqueada (remetente e destinatario)',
  !convOf(stB2, 'conv_dm1').messages.some(m => m.id === 'm_dm1') &&
  convOf(stB2, 'conv_dm1').messages.length === 2 &&
  !api.db.state.conversations.find(x => x.id === 'conv_dm1')
    .messages.some(m => m.id === 'm_dm1'));
// Cliente forjando tombstone pelo campo da conversa nao apaga alheia.
await j('POST', '/api/sync', { conversations: [{
  id: 'conv_dm1', participantIds: [idA, idB], deletedMessageIds: ['m_dm3'],
  messages: [msg('m_dm2', idA, 'fica essa')] }] }, tokA);
ok('tombstone forjado no sync nao apaga mensagem alheia',
  convOf(await stateOf(tokB), 'conv_dm1').messages
    .some(m => m.id === 'm_dm3'));
// deletedMessageIds via sync (remetente) tambem remove p/ os dois.
await j('POST', '/api/sync', { deletedMessageIds: ['m_dm2'] }, tokA);
ok('deletedMessageIds via sync do remetente remove p/ os dois',
  !convOf(await stateOf(tokB), 'conv_dm1').messages
    .some(m => m.id === 'm_dm2'));

// ---- Link de video Scorp em post/comentario ----
const video = { type: 'video', url: '/api/uploads/vid_original' };
await j('POST', '/api/posts', { posts: [
  { id: 'p_video1', authorId: idB, content: 'meu curto',
    media: [video], createdAt: new Date().toISOString() },
  { id: 'p_texto1', authorId: idB, content: 'so texto',
    media: [], createdAt: new Date().toISOString() },
  { id: 'p_foto1', authorId: idB, content: 'so foto',
    media: [{ type: 'image', url: '/api/uploads/foto1' }],
    createdAt: new Date().toISOString() },
] }, tokB);

const p1 = await j('POST', '/api/posts', { posts: [{
  id: 'p_link1', authorId: idA,
  content: 'olha isso https://scorpx.pages.dev/#/curtos/p_video1',
  createdAt: new Date().toISOString() }] }, tokA);
const link1 = p1.data.posts.find(p => p.id === 'p_link1');
ok('link curtos (scorpx) anexa media+original, content intacto',
  link1?.originalPostId === 'p_video1' &&
  link1?.originalAuthorId === idB &&
  link1?.media?.length === 1 && link1.media[0].url === video.url &&
  link1.content.includes('scorpx.pages.dev/#/curtos/p_video1'),
  JSON.stringify(link1));

await j('POST', '/api/sync', { posts: [{
  id: 'p_link2', authorId: idA,
  content: 'de novo scorp-teste.pages.dev/#/post/p_video1 !',
  createdAt: new Date().toISOString() }] }, tokA);
const link2 = postOf(await stateOf(tokA), 'p_link2');
ok('link post (dominio antigo, via sync) anexa',
  link2?.originalPostId === 'p_video1' && link2?.media?.[0]?.url === video.url);

await j('POST', '/api/sync', { posts: [{
  id: 'p_link3', authorId: idA, replyToId: 'p_texto1',
  content: 'comentario com video #/curtos/p_video1',
  createdAt: new Date().toISOString() }] }, tokA);
const link3 = postOf(await stateOf(tokB), 'p_link3');
ok('comentario (replyToId) com link pelado anexa p/ todos',
  link3?.originalPostId === 'p_video1' &&
  link3?.originalAuthorId === idB && link3?.media?.[0]?.url === video.url);

await j('POST', '/api/sync', { posts: [
  { id: 'p_link4', authorId: idA, content: 'sem video #/post/p_texto1',
    createdAt: new Date().toISOString() },
  { id: 'p_link5', authorId: idA, content: 'foto #/post/p_foto1',
    createdAt: new Date().toISOString() },
  { id: 'p_link6', authorId: idA, content: 'nada #/curtos/p_inexistente',
    createdAt: new Date().toISOString() },
  { id: 'p_link7', authorId: idA,
    content: 'externo https://exemplo.com/#/curtos/p_video1',
    createdAt: new Date().toISOString() },
] }, tokA);
const stA2 = await stateOf(tokA);
ok('link sem video/foto/inexistente/dominio alheio nao anexa',
  ['p_link4', 'p_link5', 'p_link6', 'p_link7'].every(id => {
    const p = postOf(stA2, id);
    return p && !p.originalPostId && !(p.media || []).length;
  }), JSON.stringify(['p_link4','p_link5','p_link6','p_link7']
    .map(id => postOf(stA2, id))));

// Ja com midia propria: referencia entra, midia nao e trocada.
await j('POST', '/api/sync', { posts: [{
  id: 'p_link8', authorId: idA, content: 'minha foto + #/curtos/p_video1',
  media: [{ type: 'image', url: '/api/uploads/minha' }],
  createdAt: new Date().toISOString() }] }, tokA);
const link8 = postOf(await stateOf(tokA), 'p_link8');
ok('com midia propria mantem a midia e ganha a referencia',
  link8?.originalPostId === 'p_video1' &&
  link8?.media?.length === 1 && link8.media[0].url === '/api/uploads/minha');

// Ja com originalPostId igual: nao duplica nem sobrescreve.
await j('POST', '/api/sync', { posts: [{
  id: 'p_link9', authorId: idA, content: '#/curtos/p_video1',
  originalPostId: 'p_video1', originalAuthorId: idB,
  media: [video], createdAt: new Date().toISOString() }] }, tokA);
const link9 = postOf(await stateOf(tokA), 'p_link9');
ok('originalPostId ja presente nao duplica',
  link9?.originalPostId === 'p_video1' && link9?.media?.length === 1);

// Original invisivel p/ o autor (close friends de outra) nao anexa.
await j('POST', '/api/sync', { posts: [{
  id: 'p_priv1', authorId: idB, content: 'privado', media: [video],
  visibility: 'close_friends', createdAt: new Date().toISOString() }] }, tokB);
await j('POST', '/api/sync', { posts: [{
  id: 'p_link10', authorId: idA, content: 'vazou? #/curtos/p_priv1',
  createdAt: new Date().toISOString() }] }, tokA);
const link10 = postOf(await stateOf(tokA), 'p_link10');
ok('original invisivel p/ o autor nao anexa nem vaza o video',
  !!link10 && !link10.originalPostId && !(link10.media || []).length);

// Agendado novo com link ja nasce com referencia, so p/ o dono.
await j('POST', '/api/sync', { scheduledPosts: [{
  id: 'sch_link1', content: 'amanha #/curtos/p_video1' }] }, tokA);
const schA = (await stateOf(tokA)).scheduledPosts
  .find(x => x.id === 'sch_link1');
ok('scheduledPosts novo anexa e nao vaza p/ outro',
  schA?.originalPostId === 'p_video1' &&
  schA?.media?.[0]?.url === video.url &&
  !(await stateOf(tokB)).scheduledPosts.some(x => x.id === 'sch_link1'));

// ---- dmBackgrounds: persiste so p/ o dono ----
await j('POST', '/api/sync', { userPreferences: {
  dmBackgrounds: { conv_dm1: 'fundo-azul' }, tema: 'preto' } }, tokA);
const prefA = (await stateOf(tokA)).userPreferences;
const prefB = (await stateOf(tokB)).userPreferences;
const prefAnon = (await stateOf(undefined)).userPreferences;
ok('dmBackgrounds persiste p/ o dono, sem vazar p/ outro/anonimo',
  prefA.dmBackgrounds?.conv_dm1 === 'fundo-azul' &&
  prefA.tema === 'preto' &&
  !JSON.stringify(prefB).includes('fundo-azul') &&
  !JSON.stringify(prefAnon).includes('fundo-azul'));
// Sync posterior sem dmBackgrounds nao apaga o fundo salvo.
await j('POST', '/api/sync', { userPreferences: { tema: 'branco' } }, tokA);
const prefA2 = (await stateOf(tokA)).userPreferences;
ok('sync de outra preferencia preserva dmBackgrounds',
  prefA2.dmBackgrounds?.conv_dm1 === 'fundo-azul' &&
  prefA2.tema === 'branco');

console.log(`\ndm-video: ${pass}/${pass + fail}`);
if (fail) process.exit(1);
