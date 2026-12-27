// Harness local do Worker: correcoes de seguranca da auditoria
// (Space, call/signal, mergeSync, stateFor, perfil, uploads, PATCH
// de sala), sem rede. Rodar: node tests/security.mjs
import { ScorpState } from '../worker/src/index.js';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; console.log('FALHA ' + name + (extra ? ' — ' + extra : '')); }
};

const store = new Map();
const ctx = {
  _init: null,
  blockConcurrencyWhile(fn) { this._init = fn(); },
  storage: {
    async get(key) {
      if (Array.isArray(key)) return new Map(key.filter(k => store.has(k)).map(k => [k, store.get(k)]));
      return store.get(key);
    },
    async put(key, value) {
      if (key && typeof key === 'object') for (const [k, v] of Object.entries(key)) store.set(k, v);
      else store.set(key, value);
    },
    async delete(key) { for (const k of [].concat(key)) store.delete(k); },
  },
};
const api = new ScorpState(ctx, {});
await ctx._init;

const raw = async (method, p, body, token, headers = {}) => {
  const r = await api.fetch(new Request('http://local' + p, { method,
    headers: { 'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) }));
  let data = null; try { data = await r.clone().json(); } catch {}
  return { status: r.status, data, headers: r.headers };
};
const j = raw;
const reg = (username, email, birthDate = '1990-05-01') =>
  j('POST', '/api/auth/register',
    { name: username, username, email, password: 'segredo1', birthDate });

ok('registro @ reservado -> 409', (await reg('scorp', 'r@seg.dev')).status === 409);
const tenYearsAgo = new Date(Date.now() - 10 * 365.25 * 24 * 3600 * 1000)
  .toISOString().slice(0, 10);
ok('registro menor de idade -> 403',
  (await reg('crianca_seg', 'c@seg.dev', tenYearsAgo)).status === 403);
const regA = await reg('ana_seg', 'ana@seg.dev');
const regB = await reg('beto_seg', 'beto@seg.dev');
const regC = await reg('cida_seg', 'cida@seg.dev');
ok('cadastros A/B/C', [regA, regB, regC].every(r => r.status === 200),
  JSON.stringify([regA.status, regB.status, regC.status]));
const tokA = regA.data.token, tokB = regB.data.token, tokC = regC.data.token;
const idA = regA.data.user.id, idB = regB.data.user.id, idC = regC.data.user.id;
ok('registro guarda so ano, sem birthDate na conta',
  api.db.accounts.find(a => a.id === idA).birthYear === 1990 &&
  !('birthDate' in api.db.accounts.find(a => a.id === idA)));

// ---- 1) Space ----
await j('POST', '/api/sync', { spaces: [{
  id: 'sp_seg1', hostId: idA, title: 'Space Seg', status: 'live',
  listenerCount: 1,
  participants: [{ userId: idA, role: 'host' }, { userId: idB, role: 'listener' }],
  chatMessages: [{ id: 'm_host', userId: idA, text: 'oi do host' }],
  captions: [],
}] }, tokA);
ok('chat sem login -> 401',
  (await j('POST', '/api/spaces/sp_seg1/chat', { id: 'x1', text: 'oi' })).status === 401);
ok('chat de nao-participante -> 403',
  (await j('POST', '/api/spaces/sp_seg1/chat', { id: 'x2', text: 'oi' }, tokC)).status === 403);
ok('chat de listener -> 403',
  (await j('POST', '/api/spaces/sp_seg1/chat', { id: 'x3', text: 'oi' }, tokB)).status === 403);
ok('chat host com autor falsificado -> autor forcado',
  (await j('POST', '/api/spaces/sp_seg1/chat',
    { id: 'm_spoof', userId: idB, authorId: idB, text: 'sou o beto?' }, tokA)).status === 200 &&
  api.db.state.spaces[0].chatMessages.find(m => m.id === 'm_spoof').userId === idA);
ok('audio de nao-participante -> 403',
  (await j('POST', '/api/spaces/sp_seg1/audio', { data: 'aGVsbG8=' }, tokC)).status === 403);
ok('audio de listener -> 403',
  (await j('POST', '/api/spaces/sp_seg1/audio', { data: 'aGVsbG8=' }, tokB)).status === 403);
// host promove B a speaker via sync (host manda no Space)
await j('POST', '/api/sync', { spaces: [{ id: 'sp_seg1', hostId: idA,
  participants: [{ userId: idA, role: 'host' }, { userId: idB, role: 'speaker' }] }] }, tokA);
ok('chat de speaker -> 200 autor forcado',
  (await j('POST', '/api/spaces/sp_seg1/chat',
    { id: 'm_b_chat', userId: idA, text: 'fala do beto' }, tokB)).status === 200 &&
  api.db.state.spaces[0].chatMessages.find(m => m.id === 'm_b_chat').userId === idB);
ok('audio de speaker -> 200',
  (await j('POST', '/api/spaces/sp_seg1/audio',
    { userId: idA, data: 'aGVsbG8=', mimeType: 'audio/webm', durationMs: 400 },
    tokB)).status === 200);
ok('GET audio sem login -> 401',
  (await j('GET', '/api/spaces/sp_seg1/audio')).status === 401);
const audioC = await j('GET', '/api/spaces/sp_seg1/audio', undefined, tokC);
ok('GET audio logado traz chunk do speaker (autor real)',
  audioC.status === 200 && audioC.data.chunks.length === 1 &&
  audioC.data.chunks[0].userId === idB);
const audioB = await j('GET', '/api/spaces/sp_seg1/audio', undefined, tokB);
ok('GET audio nao devolve o proprio audio', audioB.data.chunks.length === 0);
ok('GET live publico ao vivo sem login -> 200 (cliente sem Authorization)',
  (await j('GET', '/api/spaces/sp_seg1/live')).status === 200);
ok('GET live logado -> 200',
  (await j('GET', '/api/spaces/sp_seg1/live', undefined, tokC)).status === 200);
ok('GET recording sem login -> 401',
  (await j('GET', '/api/spaces/sp_seg1/recording')).status === 401);
ok('recording ao vivo p/ nao-participante -> 403',
  (await j('GET', '/api/spaces/sp_seg1/recording', undefined, tokC)).status === 403);
ok('recording ao vivo p/ participante -> 200 c/ chunk',
  (await j('GET', '/api/spaces/sp_seg1/recording', undefined, tokB))
    .data.chunks.length === 1);
ok('Space inexistente: chat/audio/live/recording -> 404',
  (await j('POST', '/api/spaces/sp_nada/chat', { text: 'oi' }, tokA)).status === 404 &&
  (await j('POST', '/api/spaces/sp_nada/audio', { data: 'aGk=' }, tokA)).status === 404 &&
  (await j('GET', '/api/spaces/sp_nada/audio', undefined, tokA)).status === 404 &&
  (await j('GET', '/api/spaces/sp_nada/live', undefined, tokA)).status === 404 &&
  (await j('GET', '/api/spaces/sp_nada/recording', undefined, tokA)).status === 404);
// encerra: chat/audio param; gravacao publica encerrada abre p/ logado
await j('POST', '/api/sync', { spaces: [{ id: 'sp_seg1', hostId: idA, status: 'ended' }] }, tokA);
ok('chat em Space encerrado -> 409',
  (await j('POST', '/api/spaces/sp_seg1/chat', { id: 'x9', text: 'tarde' }, tokB)).status === 409);
ok('audio em Space encerrado -> 409',
  (await j('POST', '/api/spaces/sp_seg1/audio', { data: 'aGk=' }, tokB)).status === 409);
ok('recording publico encerrado p/ logado -> 200',
  (await j('GET', '/api/spaces/sp_seg1/recording', undefined, tokC))
    .data.chunks.length === 1);

// ---- 3) mergeSync de Space (nao-host) ----
await j('POST', '/api/sync', { spaces: [{ id: 'sp_seg1', hostId: idA, status: 'live' }] }, tokA);
await j('POST', '/api/sync', { spaces: [{
  id: 'sp_seg1', hostId: idA, title: 'Titulo hackeado', status: 'ended',
  participants: [{ userId: idB, role: 'host', isSpeaking: true },
    { userId: idC, role: 'speaker' }],
  chatMessages: [
    { id: 'm_fake', userId: idA, text: 'falso da ana' },
    { id: 'm_b_sync', userId: idB, text: 'propria do beto' }],
  captions: [
    { id: 'cap_fake', userId: idA, text: 'legenda falsa' },
    { id: 'cap_b', userId: idB, text: 'legenda do beto' }],
  listeners: [idC],
}] }, tokB);
const sp1 = api.db.state.spaces.find(s => s.id === 'sp_seg1');
ok('mergeSync nao-host: titulo/status do host intactos',
  sp1.title === 'Space Seg' && sp1.status === 'live');
ok('mergeSync nao-host: host continua, sem promover a si, sem injetar terceiro',
  sp1.participants.find(p => p.userId === idA)?.role === 'host' &&
  sp1.participants.find(p => p.userId === idB)?.role === 'speaker' &&
  sp1.participants.find(p => p.userId === idB)?.isSpeaking === true &&
  !sp1.participants.some(p => p.userId === idC));
ok('mergeSync nao-host: chat alheio intacto, propria mensagem entra',
  sp1.chatMessages.some(m => m.id === 'm_host') &&
  sp1.chatMessages.some(m => m.id === 'm_b_chat') &&
  !sp1.chatMessages.some(m => m.id === 'm_fake') &&
  sp1.chatMessages.some(m => m.id === 'm_b_sync'));
ok('mergeSync nao-host: captions so a propria; listeners sem injetar',
  !sp1.captions.some(c => c.id === 'cap_fake') &&
  sp1.captions.some(c => c.id === 'cap_b') &&
  !(sp1.listeners || []).includes(idC));
await j('POST', '/api/sync', { spaces: [{ id: 'sp_seg1', hostId: idA,
  participants: [{ userId: idA, role: 'host' }] }] }, tokB);
ok('mergeSync nao-host: sair remove so a propria entrada',
  !api.db.state.spaces[0].participants.some(p => p.userId === idB) &&
  api.db.state.spaces[0].participants.some(p => p.userId === idA));
await j('POST', '/api/sync', { spaces: [{ id: 'sp_seg1', hostId: idA,
  participants: [{ userId: idA, role: 'host' },
    { userId: idB, role: 'speaker', handRaised: true }] }] }, tokB);
ok('mergeSync nao-host: reentrar volta como listener',
  api.db.state.spaces[0].participants.find(p => p.userId === idB)?.role === 'listener');
await j('POST', '/api/sync', { spaces: [{ id: 'sp_seg1', hostId: idA,
  chatMessages: [{ id: 'm_listener_sync', userId: idB, text: 'listener pelo sync' }] }] }, tokB);
ok('mergeSync listener nao posta chat pelo sync',
  !api.db.state.spaces[0].chatMessages.some(m => m.id === 'm_listener_sync'));

// ---- 2) call/signal ----
const room = await j('POST', '/api/rooms',
  { kind: 'group', name: 'Sala Seg', visibility: 'public' }, tokA);
const roomId = room.data.room.id;
await j('POST', `/api/rooms/${roomId}/join`, {}, tokB);
ok('call room: nao-membro POST -> 403',
  (await j('POST', '/api/call/signal',
    { room: 'room:' + roomId, type: 'join' }, tokC)).status === 403);
ok('call room: nao-membro GET -> 403',
  (await j('GET', '/api/call/signal?room=' + encodeURIComponent('room:' + roomId),
    undefined, tokC)).status === 403);
ok('call room: membro join -> 200',
  (await j('POST', '/api/call/signal',
    { room: 'room:' + roomId, type: 'join' }, tokB)).status === 200);
ok('call tipo fora da whitelist -> 400',
  (await j('POST', '/api/call/signal',
    { room: 'room:' + roomId, type: 'hack' }, tokB)).status === 400);
ok('call to fora da sala -> 403',
  (await j('POST', '/api/call/signal',
    { room: 'room:' + roomId, type: 'offer', to: idC }, tokB)).status === 403);
const callGet = await j('GET',
  '/api/call/signal?room=' + encodeURIComponent('room:' + roomId), undefined, tokA);
ok('call membro recebe sinal', callGet.status === 200 &&
  callGet.data.items.some(i => i.type === 'join' && i.from === idB));
await j('POST', '/api/sync', { conversations: [
  { id: 'conv_seg1', participantIds: [idA, idB], messages: [] }] }, tokA);
ok('call dm: nao-participante -> 403',
  (await j('POST', '/api/call/signal',
    { room: 'dm:conv_seg1', type: 'join' }, tokC)).status === 403);
ok('call dm: participante -> 200',
  (await j('POST', '/api/call/signal',
    { room: 'dm:conv_seg1', type: 'join' }, tokB)).status === 200);
ok('call room malformada -> 400',
  (await j('POST', '/api/call/signal', { room: 'qualquer', type: 'join' }, tokB)).status === 400);
let saw429 = false;
for (let i = 0; i < 140 && !saw429; i++) {
  const r = await j('POST', '/api/call/signal',
    { room: 'dm:conv_seg1', type: 'ice', to: idA, payload: { candidate: {} } }, tokB);
  if (r.status === 429) saw429 = true;
}
ok('call rate-limit por usuario -> 429', saw429);

// ---- 4) stateFor colecoes privadas ----
api.db.state.eliminatedPosts = [{ id: 'elim_seg', content: 'eliminado' }];
await j('POST', '/api/sync', {
  drafts: [{ id: 'dr_a', content: 'rascunho da ana' }],
  scheduledPosts: [{ id: 'sch_a', content: 'agendado da ana' }],
  bookmarkFolders: [{ id: 'bf_a', name: 'Pasta da Ana' }],
  supportTickets: [{ id: 'tkt_a', userId: idA, subject: 'ajuda' }],
  lgpdRequests: [{ id: 'lgpd_a', userId: idA }],
  reports: [{ id: 'rep_a', reporterId: idA, reportedUserId: idB }],
}, tokA);
const stateB = (await j('GET', '/api/state', undefined, tokB)).data;
const stateA = (await j('GET', '/api/state', undefined, tokA)).data;
for (const [key, id] of [['drafts', 'dr_a'], ['scheduledPosts', 'sch_a'],
    ['bookmarkFolders', 'bf_a'], ['supportTickets', 'tkt_a'],
    ['lgpdRequests', 'lgpd_a'], ['reports', 'rep_a']]) {
  ok(`stateFor ${key}: dono ve, terceiro nao, chave presente`,
    Array.isArray(stateB[key]) && !stateB[key].some(x => x.id === id) &&
    stateA[key].some(x => x.id === id));
}
ok('stateFor eliminatedPosts vazio p/ todos',
  stateA.eliminatedPosts.length === 0 && stateB.eliminatedPosts.length === 0);
await j('POST', '/api/sync', {
  liveStudio: { [idA]: { title: 'live da ana', streamKey: 'chave_seg_a' } },
}, tokA);
const stateLiveA = (await j('GET', '/api/state', undefined, tokA)).data;
const stateLiveB = (await j('GET', '/api/state', undefined, tokB)).data;
const stateLiveAnon = (await j('GET', '/api/state')).data;
ok('stateFor liveStudio/streamKey: so o dono ve',
  stateLiveA.liveStudio?.[idA]?.streamKey === 'chave_seg_a' &&
  !JSON.stringify(stateLiveB.liveStudio || {}).includes('chave_seg_a') &&
  !JSON.stringify(stateLiveAnon.liveStudio || {}).includes('chave_seg_a'));
await j('POST', '/api/sync', {
  drafts: [{ id: 'dr_fake', userId: idA, content: 'plantado' }],
  reports: [{ id: 'rep_fake', reporterId: idA }],
}, tokB);
const stateA2 = (await j('GET', '/api/state', undefined, tokA)).data;
ok('mergeSync privado com dono alheio nao entra',
  !stateA2.drafts.some(x => x.id === 'dr_fake') &&
  !stateA2.reports.some(x => x.id === 'rep_fake'));

// ---- 5) PATCH perfil / username ----
const nameBefore = api.db.accounts.find(a => a.id === idB).name;
ok('PATCH perfil username reservado -> 409 sem mutar nome',
  (await j('PATCH', '/api/auth/profile',
    { name: 'Nome Hackeado', username: 'admin' }, tokB)).status === 409 &&
  api.db.accounts.find(a => a.id === idB).name === nameBefore);
ok('PATCH perfil birthDate menor -> 403 sem mutar nome',
  (await j('PATCH', '/api/auth/profile',
    { name: 'Nome Hackeado', birthDate: tenYearsAgo }, tokB)).status === 403 &&
  api.db.accounts.find(a => a.id === idB).name === nameBefore);
ok('PATCH perfil birthDate invalida -> 400',
  (await j('PATCH', '/api/auth/profile', { birthDate: '1995-02-30' }, tokB)).status === 400);
const profOk = await j('PATCH', '/api/auth/profile',
  { birthDate: '1995-03-02' }, tokB);
const acctB = api.db.accounts.find(a => a.id === idB);
ok('PATCH perfil birthDate 18+: guarda so ano, sem data completa',
  profOk.status === 200 && acctB.birthYear === 1995 &&
  acctB.ageVerified === true && !('birthDate' in acctB) &&
  profOk.data.user.birthDate === '');
ok('PATCH username reservado -> 409',
  (await j('PATCH', '/api/auth/username', { username: 'oscix' }, tokB)).status === 409);
ok('PATCH username valido -> 200 (e volta)',
  (await j('PATCH', '/api/auth/username', { username: 'beto_seg2' }, tokB)).status === 200 &&
  (await j('PATCH', '/api/auth/username', { username: 'beto_seg' }, tokB)).status === 200);

// ---- 6) uploads cache ----
const upRaw = async (bytes, type, token) => {
  const r = await api.fetch(new Request('http://local/api/upload', { method: 'POST',
    headers: { 'Content-Type': type, Authorization: 'Bearer ' + token }, body: bytes }));
  let data = null; try { data = await r.json(); } catch {}
  return { status: r.status, data };
};
const getRaw = async (p, token, headers = {}) => {
  const r = await api.fetch(new Request('http://local' + p,
    { headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers } }));
  return { status: r.status, headers: r.headers, text: await r.text() };
};
const upPub = await upRaw(new Uint8Array([137, 80, 78, 71, 1, 2, 3]), 'image/png', tokA);
const gotPub = await getRaw(upPub.data.url, null);
ok('upload publico: immutable + ETag',
  gotPub.status === 200 &&
  gotPub.headers.get('cache-control') === 'public, max-age=31536000, immutable' &&
  !!gotPub.headers.get('etag'));
const got304 = await getRaw(upPub.data.url, null,
  { 'If-None-Match': gotPub.headers.get('etag') });
ok('upload publico If-None-Match -> 304', got304.status === 304);
const upRoom = await upRaw(new Uint8Array([137, 80, 78, 71, 9, 9]), 'image/png', tokA);
await j('POST', `/api/rooms/${roomId}/messages`,
  { text: 'foto da sala', imageUrl: upRoom.data.url, imageW: 10, imageH: 10 }, tokA);
const gotRoom = await getRaw(upRoom.data.url, tokB);
ok('upload de sala: private/no-store, sem ETag',
  gotRoom.status === 200 &&
  gotRoom.headers.get('cache-control') === 'private, no-store' &&
  !gotRoom.headers.get('etag'));
const gotRoomAnon = await getRaw(upRoom.data.url, null);
ok('upload de sala sem login -> 404 private/no-store',
  gotRoomAnon.status === 404 &&
  gotRoomAnon.headers.get('cache-control') === 'private, no-store');

// ---- 7) PATCH de sala atomico ----
ok('PATCH sala handle invalido nao muda nome',
  (await j('PATCH', '/api/rooms/' + roomId,
    { name: 'Nome Novo', handle: 'A B!' }, tokA)).status === 400 &&
  (await j('GET', '/api/rooms/' + roomId, undefined, tokA)).data.room.name === 'Sala Seg');
ok('PATCH sala foto invalida nao muda nome',
  (await j('PATCH', '/api/rooms/' + roomId,
    { name: 'Nome Novo', photoUrl: 'https://evil.example/x.png' }, tokA)).status === 400 &&
  (await j('GET', '/api/rooms/' + roomId, undefined, tokA)).data.room.name === 'Sala Seg');
ok('PATCH sala descricao longa nao muda nome/visibilidade',
  (await j('PATCH', '/api/rooms/' + roomId,
    { name: 'Nome Novo', visibility: 'private', description: 'x'.repeat(281) },
    tokA)).status === 400 &&
  (await j('GET', '/api/rooms/' + roomId, undefined, tokA)).data.room.visibility === 'public');
const patchOk = await j('PATCH', '/api/rooms/' + roomId,
  { name: 'Nome Novo', handle: 'sala_seg' }, tokA);
ok('PATCH sala valido aplica tudo',
  patchOk.status === 200 && patchOk.data.room.name === 'Nome Novo' &&
  patchOk.data.room.handle === 'sala_seg');

// ---- 8) bloqueantes revisor 28: Space privado/publico ----
// Privado: host A, speaker B, invasor C (logado) e anonimo.
await j('POST', '/api/sync', { spaces: [{
  id: 'sp_priv1', hostId: idA, title: 'Space Privado Secreto',
  visibility: 'private', status: 'live', listenerCount: 0,
  inviteCode: 'nao-pode-vazar',
  participants: [{ userId: idA, role: 'host' }, { userId: idB, role: 'speaker' }],
  chatMessages: [{ id: 'm_priv', userId: idA, text: 'segredo do privado' }],
  captions: [],
}] }, tokA);
await j('POST', '/api/spaces/sp_priv1/audio',
  { data: 'cHJpdmFkbw==', mimeType: 'audio/webm', durationMs: 300 }, tokB);
const stateC = (await j('GET', '/api/state', undefined, tokC)).data;
const stateAnon = (await j('GET', '/api/state')).data;
const stateHost = (await j('GET', '/api/state', undefined, tokA)).data;
ok('stateFor: privado fora p/ invasor e anonimo, dentro p/ host',
  !stateC.spaces.some(s => s.id === 'sp_priv1') &&
  !stateAnon.spaces.some(s => s.id === 'sp_priv1') &&
  stateHost.spaces.some(s => s.id === 'sp_priv1') &&
  stateC.spaces.some(s => s.id === 'sp_seg1'));
ok('live privado: anonimo -> 401, invasor -> 403, participante -> 200',
  (await j('GET', '/api/spaces/sp_priv1/live')).status === 401 &&
  (await j('GET', '/api/spaces/sp_priv1/live', undefined, tokC)).status === 403 &&
  (await j('GET', '/api/spaces/sp_priv1/live', undefined, tokB)).status === 200);
ok('audio privado: invasor -> 403, host ouve chunk do speaker',
  (await j('GET', '/api/spaces/sp_priv1/audio', undefined, tokC)).status === 403 &&
  (await j('GET', '/api/spaces/sp_priv1/audio', undefined, tokA))
    .data.chunks.some(c => c.userId === idB));
// Invasor tenta auto-entrar pelo sync (participants + listeners).
await j('POST', '/api/sync', { spaces: [{
  id: 'sp_priv1', hostId: idA,
  participants: [{ userId: idA, role: 'host' },
    { userId: idC, id: idC, role: 'listener' }],
  listeners: [idC],
}] }, tokC);
const privAfter = api.db.state.spaces.find(s => s.id === 'sp_priv1');
ok('mergeSync: invasor nao auto-entra em privado (participants/listeners)',
  !privAfter.participants.some(p => p.userId === idC) &&
  !(privAfter.listeners || []).includes(idC) &&
  (await j('GET', '/api/spaces/sp_priv1/live', undefined, tokC)).status === 403 &&
  (await j('GET', '/api/spaces/sp_priv1/audio', undefined, tokC)).status === 403);
// Publico ao vivo: anonimo le participantes/chat, sem email alheio.
await j('POST', '/api/sync', { spaces: [{
  id: 'sp_pub1', hostId: idA, title: 'Space Publico', status: 'live',
  listenerCount: 0, inviteCode: 'nao-pode-vazar',
  participants: [{ userId: idA, role: 'host', email: 'ana@seg.dev' }],
  chatMessages: [{ id: 'm_pub', userId: idA, text: 'oi publico' }],
  captions: [],
}] }, tokA);
const liveAnon = await j('GET', '/api/spaces/sp_pub1/live');
ok('live publico ao vivo sem login -> 200 c/ participantes e chat',
  liveAnon.status === 200 && liveAnon.data.space.id === 'sp_pub1' &&
  liveAnon.data.space.participants.some(p => p.userId === idA) &&
  liveAnon.data.space.chatMessages.some(m => m.id === 'm_pub'));
ok('live publico anonimo: sem inviteCode/email de participante',
  !('inviteCode' in liveAnon.data.space) &&
  !liveAnon.data.space.participants.some(p => p.email) &&
  liveAnon.data.participantUsers.every(u => !u.email && !u.birthDate));
ok('live publico logado normal -> 200',
  (await j('GET', '/api/spaces/sp_pub1/live', undefined, tokC)).status === 200);
// Entrada em publico ao vivo continua, identidade forcada do logado.
await j('POST', '/api/sync', { spaces: [{
  id: 'sp_pub1', hostId: idA,
  participants: [{ userId: idA, role: 'host' },
    { userId: idC, id: idA, role: 'host', authorName: 'ana_seg',
      authorHandle: 'ana_seg', speakerId: idA, name: 'ana_seg' }],
}] }, tokC);
const pubEntry = api.db.state.spaces.find(s => s.id === 'sp_pub1')
  .participants.find(p => p.userId === idC);
ok('mergeSync: entra em publico ao vivo como listener, identidade forcada',
  !!pubEntry && pubEntry.id === idC && pubEntry.role === 'listener' &&
  pubEntry.authorName === 'cida_seg' && pubEntry.authorHandle === 'cida_seg' &&
  pubEntry.speakerId === idC && pubEntry.name === 'cida_seg');
// Encerrado: auto-entrada barrada mesmo publico.
await j('POST', '/api/sync', { spaces: [{
  id: 'sp_end1', hostId: idA, title: 'Space Encerrado', status: 'ended',
  endedAt: new Date().toISOString(),
  participants: [{ userId: idA, role: 'host' }], chatMessages: [], captions: [],
}] }, tokA);
await j('POST', '/api/sync', { spaces: [{
  id: 'sp_end1', hostId: idA,
  participants: [{ userId: idA, role: 'host' },
    { userId: idC, id: idC, role: 'listener' }],
  listeners: [idC],
}] }, tokC);
const endAfter = api.db.state.spaces.find(s => s.id === 'sp_end1');
ok('mergeSync: nao auto-entra em Space encerrado',
  !endAfter.participants.some(p => p.userId === idC) &&
  !(endAfter.listeners || []).includes(idC));
ok('live publico encerrado sem login -> 401, logado -> 200',
  (await j('GET', '/api/spaces/sp_end1/live')).status === 401 &&
  (await j('GET', '/api/spaces/sp_end1/live', undefined, tokC)).status === 200);
// Mensagem propria pelo sync: autor forcado (speaker B no privado).
await j('POST', '/api/sync', { spaces: [{
  id: 'sp_priv1', hostId: idA,
  chatMessages: [{ id: 'm_priv_spoof', userId: idB, authorId: idA,
    speakerId: idA, authorName: 'ana_seg', authorHandle: 'ana_seg',
    text: 'fala do beto no privado' }],
}] }, tokB);
const privMsg = api.db.state.spaces.find(s => s.id === 'sp_priv1')
  .chatMessages.find(m => m.id === 'm_priv_spoof');
ok('mergeSync: mensagem propria com autor forcado do logado',
  !!privMsg && privMsg.userId === idB && privMsg.authorId === idB &&
  privMsg.speakerId === idB && privMsg.authorName === 'beto_seg' &&
  privMsg.authorHandle === 'beto_seg');
// POST chat: teto de texto e speakerId forcado.
ok('POST chat Space texto > 2000 -> 400',
  (await j('POST', '/api/spaces/sp_pub1/chat',
    { id: 'm_big', text: 'x'.repeat(2001) }, tokA)).status === 400 &&
  !api.db.state.spaces.find(s => s.id === 'sp_pub1')
    .chatMessages.some(m => m.id === 'm_big'));
ok('POST chat Space speakerId falsificado -> forcado',
  (await j('POST', '/api/spaces/sp_pub1/chat',
    { id: 'm_pub_spoof', speakerId: idB, text: 'oi' }, tokA)).status === 200 &&
  api.db.state.spaces.find(s => s.id === 'sp_pub1')
    .chatMessages.find(m => m.id === 'm_pub_spoof').speakerId === idA);

// ---- Solicitacao DM aceita/recusada persiste (v32) ----
const dmMsg = (id, senderId, text) => ({ id, senderId, text,
  createdAt: new Date().toISOString() });
await j('POST', '/api/sync', { conversations: [{
  id: 'conv_req1', participantIds: [idA, idB],
  messages: [dmMsg('m_req1', idA, 'oi beto')] }] }, tokA);
let convReq = api.db.state.conversations.find(c => c.id === 'conv_req1');
ok('DM nova de um lado so vira solicitacao p/ outro',
  convReq.isRequest === true && convReq.requestForUserId === idB);
// remetente nao aceita a propria solicitacao pelo sync
await j('POST', '/api/sync', { conversations: [{
  id: 'conv_req1', participantIds: [idA, idB], isRequest: false,
  messages: [dmMsg('m_req1', idA, 'oi beto')] }] }, tokA);
convReq = api.db.state.conversations.find(c => c.id === 'conv_req1');
ok('remetente nao aceita a propria solicitacao',
  convReq.isRequest === true && convReq.requestForUserId === idB);
// aceite pelo sync do destinatario (formato do bundle:
// isRequest=false sem requestForUserId) persiste
await j('POST', '/api/sync', { conversations: [{
  id: 'conv_req1', participantIds: [idA, idB], isRequest: false,
  messages: [dmMsg('m_req1', idA, 'oi beto')] }] }, tokB);
convReq = api.db.state.conversations.find(c => c.id === 'conv_req1');
ok('aceitar pelo sync limpa requestForUserId',
  convReq.isRequest === false && !convReq.requestForUserId);
// sync velho do remetente nao reverte o aceite
await j('POST', '/api/sync', { conversations: [{
  id: 'conv_req1', participantIds: [idA, idB], isRequest: true,
  requestForUserId: idB,
  messages: [dmMsg('m_req1', idA, 'oi beto')] }] }, tokA);
convReq = api.db.state.conversations.find(c => c.id === 'conv_req1');
ok('aceite nao reverte com sync velho',
  convReq.isRequest === false && !convReq.requestForUserId);
// recusar pelo endpoint: some do state de quem recusou
await j('POST', '/api/sync', { conversations: [{
  id: 'conv_req2', participantIds: [idA, idC],
  messages: [dmMsg('m_req2', idA, 'oi cida')] }] }, tokA);
ok('remetente nao recusa a propria solicitacao -> 403',
  (await j('POST', '/api/dm/request-action',
    { conversationId: 'conv_req2', action: 'decline' }, tokA)).status === 403);
ok('recusar solicitacao -> 200',
  (await j('POST', '/api/dm/request-action',
    { conversationId: 'conv_req2', action: 'decline' }, tokC)).status === 200);
const stateC2 = (await j('GET', '/api/state', undefined, tokC)).data;
ok('recusada nao volta no state de quem recusou',
  !stateC2.conversations.some(c => c.id === 'conv_req2'));
// sync velho do remetente nao ressuscita a recusada
await j('POST', '/api/sync', { conversations: [{
  id: 'conv_req2', participantIds: [idA, idC],
  messages: [dmMsg('m_req2', idA, 'oi cida')] }] }, tokA);
const stateC3 = (await j('GET', '/api/state', undefined, tokC)).data;
ok('recusada nao ressuscita com sync velho',
  !stateC3.conversations.some(c => c.id === 'conv_req2'));
// mensagem nova reabre como solicitacao
await j('POST', '/api/sync', { conversations: [{
  id: 'conv_req2', participantIds: [idA, idC],
  messages: [dmMsg('m_req2', idA, 'oi cida'),
    dmMsg('m_req3', idA, 'de novo')] }] }, tokA);
const stateC4 = (await j('GET', '/api/state', undefined, tokC)).data;
const convReq2 = stateC4.conversations.find(c => c.id === 'conv_req2');
ok('mensagem nova reabre solicitacao recusada',
  !!convReq2 && convReq2.isRequest === true &&
  convReq2.requestForUserId === idC);
// aceitar pelo endpoint
ok('aceitar pelo endpoint -> 200',
  (await j('POST', '/api/dm/request-action',
    { conversationId: 'conv_req2', action: 'accept' }, tokC)).status === 200);
const stateC5 = (await j('GET', '/api/state', undefined, tokC)).data;
const convReq2b = stateC5.conversations.find(c => c.id === 'conv_req2');
ok('aceita fica na caixa (sem requestForUserId)',
  !!convReq2b && convReq2b.isRequest === false &&
  !convReq2b.requestForUserId);

console.log(`\n${pass} passaram, ${fail} falharam`);
process.exit(fail ? 1 : 0);
