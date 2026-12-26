// Harness local do Worker: grupos e canais na DM (v11), sem rede.
// Instancia o Durable Object com storage fake em memória e exercita
// o contrato /api/rooms com duas contas + membros sintéticos.
// Rodar: node tests/rooms.mjs   (exit != 0 se algo falhar)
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

const j = async (method, p, body, token) => {
  const r = await api.fetch(new Request('http://local' + p, { method,
    headers: { 'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) }));
  let data = null; try { data = await r.json(); } catch {}
  return { status: r.status, data };
};

const h = await j('GET', '/api/health');
ok('health version=15', h.data.version === 15, JSON.stringify(h.data));

const regA = await j('POST', '/api/auth/register',
  { name: 'Ana Sala', username: 'ana_sala', email: 'ana@sala.dev', password: 'segredo1' });
const regB = await j('POST', '/api/auth/register',
  { name: 'Beto Sala', username: 'beto_sala', email: 'beto@sala.dev', password: 'segredo2' });
ok('cadastros A/B', regA.status === 200 && regB.status === 200);
const tokA = regA.data.token, tokB = regB.data.token;
const idA = regA.data.user.id, idB = regB.data.user.id;

ok('rooms sem login -> 401', (await j('GET', '/api/rooms')).status === 401);
ok('kind inválido -> 400', (await j('POST', '/api/rooms',
  { kind: 'forum', name: 'X' }, tokA)).status === 400);
ok('nome vazio -> 400', (await j('POST', '/api/rooms',
  { kind: 'group', name: '  ' }, tokA)).status === 400);
ok('handle inválido -> 400', (await j('POST', '/api/rooms',
  { kind: 'group', name: 'X', handle: 'A B!' }, tokA)).status === 400);

// ---- grupo público ----
const g = await j('POST', '/api/rooms',
  { kind: 'group', name: 'Turma da Sala', description: 'grupo de prova',
    visibility: 'public', handle: 'Turma_Sala' }, tokA);
ok('A cria grupo público -> 201 summary', g.status === 201 &&
  g.data.room.kind === 'group' && g.data.room.handle === 'turma_sala' &&
  g.data.room.role === 'owner' && g.data.room.joined === true &&
  g.data.room.memberCount === 1 && g.data.room.lastMessage === null,
  JSON.stringify(g.data));
const gid = g.data.room.id;
ok('handle duplicado -> 409', (await j('POST', '/api/rooms',
  { kind: 'channel', name: 'Outro', handle: 'turma_sala' }, tokB)).status === 409);

const busca = await j('GET', '/api/rooms?q=turma', undefined, tokB);
ok('B busca e acha o grupo público', busca.status === 200 &&
  busca.data.rooms.some(r => r.id === gid && r.joined === false && r.role === null));
const buscaKind = await j('GET', '/api/rooms?kind=channel', undefined, tokB);
ok('filtro kind=channel não traz grupo', !buscaKind.data.rooms.some(r => r.id === gid));

const preview = await j('GET', '/api/rooms/' + gid, undefined, tokB);
ok('não-membro em público: prévia preview/canJoin, sem membros', preview.status === 200 &&
  preview.data.room.preview === true && preview.data.room.canJoin === true &&
  preview.data.room.joined === false && preview.data.room.inviteCode === null &&
  preview.data.room.pinnedMessage === null &&
  preview.data.members.length === 0 && preview.data.messages.length === 0);
ok('não-membro postar -> 403', (await j('POST', `/api/rooms/${gid}/messages`,
  { text: 'oi' }, tokB)).status === 403);
ok('não-membro ler mensagens -> 403',
  (await j('GET', `/api/rooms/${gid}/messages`, undefined, tokB)).status === 403);

const join = await j('POST', `/api/rooms/${gid}/join`, {}, tokB);
ok('B entra -> memberCount 2, role member', join.status === 200 &&
  join.data.room.memberCount === 2 && join.data.room.role === 'member');
const join2 = await j('POST', `/api/rooms/${gid}/join`, {}, tokB);
ok('join idempotente', join2.status === 200 && join2.data.room.memberCount === 2);

const mA = await j('POST', `/api/rooms/${gid}/messages`,
  { text: 'oi do grupo, sou a Ana', authorId: idB }, tokA);
ok('A posta; autor é do token, não do body', mA.status === 201 &&
  mA.data.message.authorId === idA && mA.data.message.authorHandle === 'ana_sala');
const mB = await j('POST', `/api/rooms/${gid}/messages`, { text: 'oi Ana!' }, tokB);
ok('B posta no grupo', mB.status === 201 && mB.data.message.authorId === idB);
ok('mensagem vazia -> 400', (await j('POST', `/api/rooms/${gid}/messages`,
  { text: '   ' }, tokA)).status === 400);
ok('mensagem >2000 -> 400', (await j('POST', `/api/rooms/${gid}/messages`,
  { text: 'x'.repeat(2001) }, tokA)).status === 400);

const detalhe = await j('GET', '/api/rooms/' + gid, undefined, tokB);
ok('detalhe membro: members preview + últimas mensagens', detalhe.status === 200 &&
  detalhe.data.members.length === 2 &&
  detalhe.data.members[0].role === 'owner' &&
  detalhe.data.messages.length === 2 &&
  detalhe.data.room.lastMessage.text === 'oi Ana!');

// reação toggle
const react = await j('POST', `/api/rooms/${gid}/messages/${mA.data.message.id}/react`,
  { emoji: '🔥' }, tokB);
ok('B reage 🔥 -> count 1 mine true',
  react.data.message.reactions['🔥']?.count === 1 &&
  react.data.message.reactions['🔥']?.mine === true, JSON.stringify(react.data));
const reactOff = await j('POST', `/api/rooms/${gid}/messages/${mA.data.message.id}/react`,
  { emoji: '🔥' }, tokB);
ok('reagir de novo tira (toggle)', !reactOff.data.message.reactions['🔥']);
ok('emoji fora da lista -> 400', (await j('POST',
  `/api/rooms/${gid}/messages/${mA.data.message.id}/react`, { emoji: '💩' }, tokB)).status === 400);

// apagar mensagem: alheia 403, dono apaga
ok('B apagar mensagem da Ana (não é dono) -> 403',
  (await j('DELETE', `/api/rooms/${gid}/messages/${mA.data.message.id}`, undefined, tokB)).status === 403);
const delOwn = await j('DELETE', `/api/rooms/${gid}/messages/${mB.data.message.id}`, undefined, tokB);
ok('B apaga a própria', delOwn.status === 200);
const mB2 = await j('POST', `/api/rooms/${gid}/messages`, { text: 'de novo' }, tokB);
ok('dono apaga mensagem alheia',
  (await j('DELETE', `/api/rooms/${gid}/messages/${mB2.data.message.id}`, undefined, tokA)).status === 200);

// B sai e não lê mais
const leave = await j('POST', `/api/rooms/${gid}/leave`, {}, tokB);
ok('B sai -> joined false, memberCount 1', leave.status === 200 &&
  leave.data.room.joined === false && leave.data.room.memberCount === 1);
ok('depois de sair, ler -> 403',
  (await j('GET', `/api/rooms/${gid}/messages`, undefined, tokB)).status === 403);
ok('dono sair -> 400', (await j('POST', `/api/rooms/${gid}/leave`, {}, tokA)).status === 400);

// ---- canal ----
const c = await j('POST', '/api/rooms',
  { kind: 'channel', name: 'Avisos da Sala', visibility: 'public', handle: 'avisos_sala' }, tokA);
ok('A cria canal -> 201', c.status === 201 && c.data.room.kind === 'channel');
const cid = c.data.room.id;
ok('B entra no canal', (await j('POST', `/api/rooms/${cid}/join`, {}, tokB)).status === 200);
const pub = await j('POST', `/api/rooms/${cid}/messages`, { text: 'aviso importante' }, tokA);
ok('dono publica no canal', pub.status === 201);
ok('membro postar no canal -> 403', (await j('POST', `/api/rooms/${cid}/messages`,
  { text: 'eu também' }, tokB)).status === 403);
const canalMsgs = await j('GET', `/api/rooms/${cid}/messages`, undefined, tokB);
ok('membro lê o canal', canalMsgs.status === 200 &&
  canalMsgs.data.messages.some(m => m.text === 'aviso importante'));
const reactCanal = await j('POST', `/api/rooms/${cid}/messages/${pub.data.message.id}/react`,
  { emoji: '❤' }, tokB);
ok('membro reage no canal (❤ normaliza p/ ❤️)',
  reactCanal.data.message.reactions['❤️']?.count === 1);

// ---- privado ----
const p = await j('POST', '/api/rooms',
  { kind: 'group', name: 'Segredo da Ana', visibility: 'private' }, tokA);
ok('A cria grupo privado', p.status === 201);
const pid = p.data.room.id;
const listaB = await j('GET', '/api/rooms?q=Segredo', undefined, tokB);
ok('privado não aparece na busca do B', !listaB.data.rooms.some(r => r.id === pid));
ok('privado GET p/ B -> 404', (await j('GET', '/api/rooms/' + pid, undefined, tokB)).status === 404);
ok('privado join p/ B -> 404', (await j('POST', `/api/rooms/${pid}/join`, {}, tokB)).status === 404);
ok('privado mensagens p/ B -> 404',
  (await j('GET', `/api/rooms/${pid}/messages`, undefined, tokB)).status === 404);
const listaA = await j('GET', '/api/rooms', undefined, tokA);
ok('lista da A: minhas primeiro, inclui privado',
  listaA.data.rooms[0].joined === true && listaA.data.rooms.some(r => r.id === pid));

// ---- salas não vazam no /api/state ----
const state = await j('GET', '/api/state', undefined, tokB);
const stateJson = JSON.stringify(state.data);
ok('state não contém sala nem mensagem de sala',
  !stateJson.includes(gid) && !stateJson.includes('aviso importante') &&
  !stateJson.includes('Segredo da Ana'));
ok('storage: chave rooms própria, fora da chave db',
  store.has('rooms') && !JSON.stringify(store.get('db')).includes('aviso importante'));

// ---- paginação before/after ----
const pg = await j('POST', '/api/rooms', { kind: 'group', name: 'Paginação' }, tokA);
const pgid = pg.data.room.id;
const ids = [];
for (let i = 1; i <= 55; i++) {
  const m = await j('POST', `/api/rooms/${pgid}/messages`, { text: 'msg ' + i }, tokA);
  if (m.status !== 201) { ok('postar 55 p/ paginação', false, 'i=' + i + ' status=' + m.status); break; }
  ids.push(m.data.message.id);
}
ok('55 mensagens postadas', ids.length === 55);
const ultimas = await j('GET', `/api/rooms/${pgid}/messages`, undefined, tokA);
ok('GET mensagens padrão: últimas 50 cronológicas',
  ultimas.data.messages.length === 50 &&
  ultimas.data.messages[0].text === 'msg 6' &&
  ultimas.data.messages[49].text === 'msg 55');
const antes = await j('GET',
  `/api/rooms/${pgid}/messages?before=${ids[5]}&limit=50`, undefined, tokA);
ok('before=<id> traz as anteriores',
  antes.data.messages.length === 5 && antes.data.messages[4].text === 'msg 5',
  JSON.stringify(antes.data.messages?.map(m => m.text)));
const antesTs = await j('GET',
  `/api/rooms/${pgid}/messages?before=${encodeURIComponent(ultimas.data.messages[0].at)}&limit=100`,
  undefined, tokA);
ok('before=<ts> também pagina', antesTs.data.messages.length === 5 &&
  antesTs.data.messages[4].text === 'msg 5');
const depois = await j('GET',
  `/api/rooms/${pgid}/messages?after=${ids[52]}`, undefined, tokA);
ok('after=<id> traz só as novas', depois.data.messages.length === 2 &&
  depois.data.messages[0].text === 'msg 54');
ok('limit teto 100', (await j('GET', `/api/rooms/${pgid}/messages?limit=500`,
  undefined, tokA)).data.messages.length === 55);
ok('before inválido -> 400', (await j('GET',
  `/api/rooms/${pgid}/messages?before=lixo!!`, undefined, tokA)).status === 400);

// ---- muitos membros sintéticos (só local) ----
const big = await j('POST', '/api/rooms', { kind: 'channel', name: 'Canal Grande' }, tokA);
const bigId = big.data.room.id;
const roomObj = api.roomsData.rooms.find(r => r.id === bigId);
for (let i = 0; i < 5000; i++)
  roomObj.members.push({ id: 'u_sintetico_' + i, role: 'member', joinedAt: new Date().toISOString() });
await api.saveRooms();
const bigGet = await j('GET', '/api/rooms/' + bigId, undefined, tokA);
ok('memberCount 5001 sem listar todos (preview 50)',
  bigGet.data.room.memberCount === 5001 && bigGet.data.members.length === 50 &&
  bigGet.data.hasMoreMembers === true);
const bigPage = await j('GET', `/api/rooms/${bigId}?membersOffset=5000&membersLimit=50`,
  undefined, tokA);
ok('preview paginado alcança o fim', bigPage.data.members.length === 1 &&
  bigPage.data.hasMoreMembers === false);
const bigList = await j('GET', '/api/rooms?q=Canal Grande', undefined, tokB);
ok('summary na lista traz memberCount cheio',
  bigList.data.rooms[0]?.memberCount === 5001);

// ---- SSE evento rooms ----
const ac = new AbortController();
const sse = await api.fetch(new Request('http://local/api/events', { signal: ac.signal }));
const reader = sse.body.getReader();
const decoder = new TextDecoder();
let sseBuf = '';
const readUntil = async (needle) => {
  const deadline = Date.now() + 3000;
  while (!sseBuf.includes(needle) && Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    sseBuf += decoder.decode(value, { stream: true });
  }
  return sseBuf.includes(needle);
};
await readUntil('hello');
await j('POST', `/api/rooms/${gid}/messages`, { text: 'ping sse' }, tokA);
ok('SSE emite event: rooms ao postar', await readUntil('event: rooms'));
ok('SSE rooms traz roomId e action', sseBuf.includes(gid) && sseBuf.includes('"action":"message"'));
ac.abort();

// ---- apagar sala ----
ok('B apagar sala da Ana -> 403',
  (await j('DELETE', '/api/rooms/' + cid, undefined, tokB)).status === 403);
ok('dono apaga canal', (await j('DELETE', '/api/rooms/' + cid, undefined, tokA)).status === 200);
ok('canal apagado -> 404', (await j('GET', '/api/rooms/' + cid, undefined, tokA)).status === 404);
ok('handle liberado após apagar', (await j('POST', '/api/rooms',
  { kind: 'channel', name: 'Avisos 2', handle: 'avisos_sala' }, tokB)).status === 201);
ok('mensagens da sala apagada somem do storage', !store.has('roommsgs:' + cid));

// ---- não quebrou o resto ----
const sync = await j('POST', '/api/sync',
  { posts: [{ id: 'post_rooms_1', authorId: idA, text: 'feed segue vivo' }] }, tokA);
ok('sync/feed segue funcionando', sync.status === 200 &&
  sync.data.state.posts.some(p => p.id === 'post_rooms_1'));

// ---- foto + detalhes/edição (v12) ----
const png1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
const upRaw = async (bytes, type, token) => {
  const r = await api.fetch(new Request('http://local/api/upload', { method: 'POST',
    headers: { 'Content-Type': type, Authorization: 'Bearer ' + token }, body: bytes }));
  let data = null; try { data = await r.json(); } catch {}
  return { status: r.status, data };
};
const upImg1 = await upRaw(png1x1, 'image/png', tokA);
ok('upload foto ok', upImg1.status === 200 && /^\/api\/uploads\/[a-f0-9]{20}$/.test(upImg1.data.url || ''));
const fotoSala = await j('POST', '/api/rooms',
  { kind: 'group', name: 'Foto Sala', visibility: 'private', photoUrl: upImg1.data.url }, tokA);
ok('criar privado com foto', fotoSala.status === 201 && fotoSala.data.room.photoUrl === upImg1.data.url);
ok('summary traz dono', fotoSala.data.room.owner?.handle === 'ana_sala');
const fsId = fotoSala.data.room.id;
const listB = await j('GET', '/api/rooms?q=Foto%20Sala', undefined, tokB);
ok('privado c/ foto nao vaza p/ nao-membro', !listB.data.rooms.some(r => r.id === fsId));
ok('foto invalida -> 400', (await j('POST', '/api/rooms',
  { kind: 'group', name: 'X', photoUrl: 'https://evil.example/x.png' }, tokA)).status === 400);
const upTxt1 = await upRaw(Buffer.from('oi'), 'text/plain', tokA);
ok('foto nao-imagem -> 400', (await j('PATCH', '/api/rooms/' + fsId,
  { photoUrl: upTxt1.data.url }, tokA)).status === 400);
ok('membro comum nao edita -> 403', (await j('PATCH', '/api/rooms/' + gid,
  { name: 'Hackeado' }, tokB)).status === 403);
const edit = await j('PATCH', '/api/rooms/' + fsId,
  { name: 'Foto Sala 2', description: 'desc nova', visibility: 'public', handle: 'foto_sala' }, tokA);
ok('dono edita nome/desc/visibilidade/@', edit.status === 200 &&
  edit.data.room.name === 'Foto Sala 2' && edit.data.room.visibility === 'public' &&
  edit.data.room.handle === 'foto_sala');
const up2 = await upRaw(png1x1, 'image/jpeg', tokA);
const trocaFoto = await j('PATCH', '/api/rooms/' + fsId, { photoUrl: up2.data.url }, tokA);
ok('dono troca foto', trocaFoto.status === 200 && trocaFoto.data.room.photoUrl === up2.data.url);
const semFoto = await j('PATCH', '/api/rooms/' + fsId, { photoUrl: null }, tokA);
ok('dono remove foto', semFoto.status === 200 && semFoto.data.room.photoUrl === null);
await j('POST', '/api/rooms/' + fsId + '/join', {}, tokB);
const buscaM = await j('GET', '/api/rooms/' + fsId + '?membersQ=beto', undefined, tokA);
ok('busca de membros filtra', buscaM.data.members.length === 1 &&
  buscaM.data.members[0].handle === 'beto_sala');
ok('apagar sala de foto (limpeza)', (await j('DELETE', '/api/rooms/' + fsId, undefined, tokA)).status === 200);

// ---- canal Scorp dourado / nome reservado ----
const regOf = await j('POST', '/api/auth/register',
  { name: 'Scorp', username: 'scorp', email: 'oficial@sala.dev', password: 'segredo3' });
const tokOf = regOf.data.token;
const canalScorp = await j('POST', '/api/rooms',
  { kind: 'channel', name: 'Scorp', handle: 'scorp' }, tokOf);
ok('canal oficial Scorp nasce dourado', canalScorp.status === 201 &&
  canalScorp.data.room.verified === 'gold');
const grupoScorp = await j('POST', '/api/rooms',
  { kind: 'group', name: 'Scorp' }, tokOf);
ok('grupo Scorp oficial SEM dourado', grupoScorp.status === 201 &&
  !grupoScorp.data.room.verified);
ok('comum criar canal Scorp -> 403 reservado', (await j('POST', '/api/rooms',
  { kind: 'channel', name: 'Scorp' }, tokB)).status === 403);
ok('comum criar grupo Scorp -> 403 reservado', (await j('POST', '/api/rooms',
  { kind: 'group', name: ' s c o r p ' }, tokB)).status === 403);
ok('comum renomear p/ Scorp -> 403', (await j('PATCH', '/api/rooms/' + gid,
  { name: 'Scorp' }, tokA)).status === 403);
const listaScorp = await j('GET', '/api/rooms?q=scorp', undefined, tokB);
ok('busca mostra dourado so no canal', listaScorp.data.rooms
  .filter(r => r.verified === 'gold').length === 1);
await j('DELETE', '/api/rooms/' + canalScorp.data.room.id, undefined, tokOf);
await j('DELETE', '/api/rooms/' + grupoScorp.data.room.id, undefined, tokOf);

// ---- responder com citacao (dono 25/12 22:36) ----
await j('POST', '/api/rooms/' + gid + '/join', {}, tokB);
const mOrig = await j('POST', '/api/rooms/' + gid + '/messages',
  { text: 'mensagem original da Ana' }, tokA);
const mReply = await j('POST', '/api/rooms/' + gid + '/messages',
  { text: 'respondendo aqui', replyToId: mOrig.data.message.id }, tokB);
ok('resposta guarda citacao com autor e trecho',
  mReply.status === 201 && mReply.data.message.replyTo &&
  mReply.data.message.replyTo.id === mOrig.data.message.id &&
  mReply.data.message.replyTo.authorName === 'Ana Sala' &&
  mReply.data.message.replyTo.text === 'mensagem original da Ana');
ok('responder id inexistente -> 400',
  (await j('POST', '/api/rooms/' + gid + '/messages',
    { text: 'x', replyToId: 'rm_naoexiste' }, tokB)).status === 400);
const listaMsgs = await j('GET', '/api/rooms/' + gid + '/messages',
  undefined, tokA);
const replyNaLista = (listaMsgs.data.messages || [])
  .find(m => m.id === mReply.data.message.id);
ok('citacao persiste na listagem + authorVerified presente',
  !!replyNaLista && !!replyNaLista.replyTo &&
  'authorVerified' in replyNaLista);

// ---- imagem no chat (dono 25/12 22:38) ----
const chatUp = async (token, type='image/jpeg', bytes=2048) => {
  const r = await api.fetch(new Request('http://local/api/upload', {
    method: 'POST',
    headers: { 'Content-Type': type, Authorization: 'Bearer ' + token },
    body: new Uint8Array(bytes).fill(7) }));
  let data = null; try { data = await r.json(); } catch {}
  return { status: r.status, data };
};
const getUp = async (url, token) => {
  const r = await api.fetch(new Request('http://local' + url, {
    headers: token ? { Authorization: 'Bearer ' + token } : {} }));
  return r.status;
};
const chatImg = await chatUp(tokA);
ok('upload imagem ok', chatImg.status === 200 && !!chatImg.data.url);
const mImg = await j('POST', '/api/rooms/' + gid + '/messages',
  { text: 'olha essa foto', imageUrl: chatImg.data.url,
    imageW: 800, imageH: 600 }, tokA);
ok('mensagem com imagem + legenda',
  mImg.status === 201 && mImg.data.message.imageUrl === chatImg.data.url &&
  mImg.data.message.imageW === 800);
ok('membro le imagem da sala', (await getUp(chatImg.data.url, tokB)) === 200);
const regC = await j('POST', '/api/auth/register',
  { name: 'Cida Sala', username: 'cida_sala',
    email: 'cida@sala.dev', password: 'segredo4' });
ok('v15: nao-membro logado le imagem da previa publica',
  (await getUp(chatImg.data.url, regC.data.token)) === 200);
ok('sem login nao le imagem da sala -> 404',
  (await getUp(chatImg.data.url, null)) === 404);
const chatTxt = await chatUp(tokA, 'text/plain', 100);
ok('imagem invalida (texto) -> 400',
  (await j('POST', '/api/rooms/' + gid + '/messages',
    { imageUrl: chatTxt.data.url }, tokA)).status === 400);
const chatBig = await chatUp(tokA, 'image/jpeg', 1600000);
ok('imagem >1,5MB -> 413',
  (await j('POST', '/api/rooms/' + gid + '/messages',
    { imageUrl: chatBig.data.url }, tokA)).status === 413);
const mReplyImg = await j('POST', '/api/rooms/' + gid + '/messages',
  { text: 'linda!', replyToId: mImg.data.message.id }, tokB);
ok('citacao de imagem guarda miniatura',
  mReplyImg.status === 201 &&
  mReplyImg.data.message.replyTo.imageUrl === chatImg.data.url);
await j('DELETE', '/api/rooms/' + gid + '/messages/' +
  mImg.data.message.id, undefined, tokA);
ok('apagar mensagem apaga imagem -> 404',
  (await getUp(chatImg.data.url, tokA)) === 404);

ok('arco sem Premium -> 403',
  (await j('POST', '/api/profile/ring', { ring: 'gold' }, tokB)).status === 403);
ok('arco invalido -> 400',
  (await j('POST', '/api/profile/ring', { ring: 'neon' }, tokB)).status === 400);


// ---- v15: fixar, cargos, convite, previa ----
const tokC = regC.data.token, idC = regC.data.user.id;
const regD = await j('POST', '/api/auth/register',
  { name: 'Davi Sala', username: 'davi_sala', email: 'davi@sala.dev', password: 'segredo5' });
const regE = await j('POST', '/api/auth/register',
  { name: 'Eva Sala', username: 'eva_sala', email: 'eva@sala.dev', password: 'segredo6' });
const tokD = regD.data.token, tokE = regE.data.token, idD = regD.data.user.id;

const priv = await j('POST', '/api/rooms',
  { kind: 'group', name: 'Clube Privado V15', visibility: 'private' }, tokA);
const privId = priv.data.room.id;
ok('v15: sala nasce pinnedMessage/inviteCode null, membro sem previa',
  priv.status === 201 && priv.data.room.pinnedMessage === null &&
  priv.data.room.inviteCode === null && priv.data.room.preview === false &&
  priv.data.room.canJoin === false);
const pm1 = await j('POST', `/api/rooms/${privId}/messages`, { text: 'regra do clube' }, tokA);
const pm2 = await j('POST', `/api/rooms/${privId}/messages`, { text: 'segunda mensagem' }, tokA);

ok('v15: privado fora da busca de nao-membro',
  !(await j('GET', '/api/rooms?q=Clube%20Privado', undefined, tokB))
    .data.rooms.some(r => r.id === privId));
const priv404 = await j('GET', '/api/rooms/' + privId, undefined, tokB);
ok('v15: privado sem link -> 404 puro (sem nome/mensagens)',
  priv404.status === 404 && !JSON.stringify(priv404.data).includes('Clube'));
ok('v15: privado link errado -> 404',
  (await j('GET', `/api/rooms/${privId}?invite=errado`, undefined, tokB)).status === 404);
ok('v15: join privado sem codigo -> 404',
  (await j('POST', `/api/rooms/${privId}/join`, {}, tokB)).status === 404);
ok('v15: join privado codigo errado -> 403',
  (await j('POST', `/api/rooms/${privId}/join`, { invite: 'errado' }, tokB)).status === 403);
ok('v15: nao-membro gerar convite em privado -> 404',
  (await j('POST', `/api/rooms/${privId}/invite`, {}, tokB)).status === 404);

const inv1 = await j('POST', `/api/rooms/${privId}/invite`, {}, tokA);
ok('v15: dono gera convite (room.inviteCode = codigo)',
  inv1.status === 200 && typeof inv1.data.inviteCode === 'string' &&
  inv1.data.inviteCode.length >= 24 &&
  inv1.data.room.inviteCode === inv1.data.inviteCode);
const inv2 = await j('POST', `/api/rooms/${privId}/invite`, {}, tokA);
ok('v15: gerar de novo rotaciona', inv2.status === 200 &&
  inv2.data.inviteCode !== inv1.data.inviteCode);
const code = inv2.data.inviteCode;
ok('v15: codigo antigo nao abre previa -> 404',
  (await j('GET', `/api/rooms/${privId}?invite=${inv1.data.inviteCode}`, undefined, tokB)).status === 404);
ok('v15: codigo antigo nao entra -> 403',
  (await j('POST', `/api/rooms/${privId}/join`, { invite: inv1.data.inviteCode }, tokB)).status === 403);

const pin1 = await j('POST', `/api/rooms/${privId}/pin`,
  { messageId: pm1.data.message.id }, tokA);
ok('v15: dono fixa -> snapshot completo',
  pin1.status === 200 && pin1.data.room.pinnedMessage.id === pm1.data.message.id &&
  pin1.data.pinnedMessage.authorId === idA &&
  pin1.data.pinnedMessage.authorName === 'Ana Sala' &&
  pin1.data.pinnedMessage.text === 'regra do clube' &&
  pin1.data.pinnedMessage.hasImage === false, JSON.stringify(pin1.data));
ok('v15: fixar sem messageId -> 400',
  (await j('POST', `/api/rooms/${privId}/pin`, {}, tokA)).status === 400);
ok('v15: fixar mensagem inexistente -> 404',
  (await j('POST', `/api/rooms/${privId}/pin`, { messageId: 'rm_nada' }, tokA)).status === 404);

const privPreview = await j('GET', `/api/rooms/${privId}?invite=${code}`, undefined, tokB);
ok('v15: previa privada com link: chat + Entrar, sem virar membro',
  privPreview.status === 200 && privPreview.data.room.preview === true &&
  privPreview.data.room.canJoin === true &&
  privPreview.data.room.joined === false &&
  privPreview.data.room.inviteCode === null &&
  privPreview.data.room.pinnedMessage.id === pm1.data.message.id &&
  privPreview.data.messages.length === 2 && privPreview.data.members.length === 0);
ok('v15: previa nao virou membro (postar em privado -> 404)',
  (await j('POST', `/api/rooms/${privId}/messages`, { text: 'oi' }, tokB)).status === 404);

const privJoin = await j('POST', `/api/rooms/${privId}/join`, { invite: code }, tokB);
ok('v15: join com link entra como member, sem previa/inviteCode',
  privJoin.status === 200 && privJoin.data.room.role === 'member' &&
  privJoin.data.room.preview === false && privJoin.data.room.canJoin === false &&
  privJoin.data.room.inviteCode === null);
ok('v15: membro comum fixar -> 403',
  (await j('POST', `/api/rooms/${privId}/pin`, { messageId: pm2.data.message.id }, tokB)).status === 403);
ok('v15: membro comum desafixar -> 403',
  (await j('DELETE', `/api/rooms/${privId}/pin`, undefined, tokB)).status === 403);
ok('v15: membro comum gerar convite -> 403',
  (await j('POST', `/api/rooms/${privId}/invite`, {}, tokB)).status === 403);
ok('v15: membro comum mudar cargo -> 403',
  (await j('PATCH', `/api/rooms/${privId}/members/${idB}/role`, { role: 'admin' }, tokB)).status === 403);
ok('v15: membro comum editar sala -> 403',
  (await j('PATCH', '/api/rooms/' + privId, { name: 'Hack' }, tokB)).status === 403);
ok('v15: cargo invalido -> 400',
  (await j('PATCH', `/api/rooms/${privId}/members/${idB}/role`, { role: 'owner' }, tokA)).status === 400);
ok('v15: cargo de nao-membro -> 404',
  (await j('PATCH', `/api/rooms/${privId}/members/${idD}/role`, { role: 'admin' }, tokA)).status === 404);
ok('v15: dono nao muda o proprio cargo -> 403',
  (await j('PATCH', `/api/rooms/${privId}/members/${idA}/role`, { role: 'member' }, tokA)).status === 403);

const promMod = await j('PATCH', `/api/rooms/${privId}/members/${idB}/role`,
  { role: 'moderator' }, tokA);
ok('v15: dono promove moderador', promMod.status === 200 &&
  promMod.data.member.role === 'moderator');
const privDetail = await j('GET', '/api/rooms/' + privId, undefined, tokA);
ok('v15: members[].role moderator + dono ve inviteCode',
  privDetail.data.members.find(m => m.id === idB)?.role === 'moderator' &&
  privDetail.data.room.inviteCode === code);
const pin2 = await j('POST', `/api/rooms/${privId}/pin`,
  { messageId: pm2.data.message.id }, tokB);
ok('v15: moderador fixa (substitui a anterior)',
  pin2.status === 200 && pin2.data.pinnedMessage.id === pm2.data.message.id);
ok('v15: moderador editar sala -> 403',
  (await j('PATCH', '/api/rooms/' + privId, { name: 'Hack' }, tokB)).status === 403);
ok('v15: moderador mudar cargo -> 403',
  (await j('PATCH', `/api/rooms/${privId}/members/${idB}/role`, { role: 'admin' }, tokB)).status === 403);
const pm3 = await j('POST', `/api/rooms/${privId}/messages`, { text: 'apaga eu' }, tokA);
ok('v15: moderador apaga mensagem alheia',
  (await j('DELETE', `/api/rooms/${privId}/messages/${pm3.data.message.id}`, undefined, tokB)).status === 200);
const unpin = await j('DELETE', `/api/rooms/${privId}/pin`, undefined, tokB);
ok('v15: moderador desafixa', unpin.status === 200 &&
  unpin.data.pinnedMessage === null && unpin.data.room.pinnedMessage === null);
await j('POST', `/api/rooms/${privId}/pin`, { messageId: pm1.data.message.id }, tokA);
ok('v15: apagar a fixada limpa o pin',
  (await j('DELETE', `/api/rooms/${privId}/messages/${pm1.data.message.id}`, undefined, tokA)).status === 200 &&
  (await j('GET', '/api/rooms/' + privId, undefined, tokA)).data.room.pinnedMessage === null);

// admin no privado
await j('POST', `/api/rooms/${privId}/join`, { invite: code }, tokC);
ok('v15: dono promove admin',
  (await j('PATCH', `/api/rooms/${privId}/members/${idC}/role`, { role: 'admin' }, tokA)).status === 200);
const adminEdit = await j('PATCH', '/api/rooms/' + privId,
  { description: 'editado pela admin' }, tokC);
ok('v15: admin edita sala', adminEdit.status === 200 &&
  adminEdit.data.room.description === 'editado pela admin' &&
  adminEdit.data.room.inviteCode === null);
ok('v15: admin gerar convite -> 403 (so dono)',
  (await j('POST', `/api/rooms/${privId}/invite`, {}, tokC)).status === 403);
ok('v15: admin apagar sala -> 403 (so dono)',
  (await j('DELETE', '/api/rooms/' + privId, undefined, tokC)).status === 403);
ok('v15: admin nao mexe no dono -> 403',
  (await j('PATCH', `/api/rooms/${privId}/members/${idA}/role`, { role: 'member' }, tokC)).status === 403);
ok('v15: admin rebaixa moderador p/ member',
  (await j('PATCH', `/api/rooms/${privId}/members/${idB}/role`, { role: 'member' }, tokC)).status === 200);
ok('v15: admin promove member p/ moderator',
  (await j('PATCH', `/api/rooms/${privId}/members/${idB}/role`, { role: 'moderator' }, tokC)).status === 200);
ok('v15: admin promove moderator p/ admin',
  (await j('PATCH', `/api/rooms/${privId}/members/${idB}/role`, { role: 'admin' }, tokC)).status === 200);
ok('v15: admin nao mexe em outro admin -> 403',
  (await j('PATCH', `/api/rooms/${privId}/members/${idB}/role`, { role: 'member' }, tokC)).status === 403);
ok('v15: dono rebaixa admin p/ moderator',
  (await j('PATCH', `/api/rooms/${privId}/members/${idB}/role`, { role: 'moderator' }, tokA)).status === 200);
const ordem = await j('GET', '/api/rooms/' + privId, undefined, tokA);
ok('v15: membros ordenados owner>admin>moderator',
  ordem.data.members.map(m => m.role).join(',') === 'owner,admin,moderator',
  ordem.data.members.map(m => m.role).join(','));

// imagem privada: sem acesso 404, com convite le
const privImg = await chatUp(tokA);
const pmImg = await j('POST', `/api/rooms/${privId}/messages`,
  { text: 'foto do clube', imageUrl: privImg.data.url, imageW: 10, imageH: 10 }, tokA);
ok('v15: imagem no privado posta', pmImg.status === 201);
ok('v15: imagem privada sem acesso -> 404',
  (await getUp(privImg.data.url, tokD)) === 404);
ok('v15: imagem privada com ?invite= valido -> 200',
  (await getUp(privImg.data.url + '?invite=' + code, tokD)) === 200);
ok('v15: imagem privada convite errado -> 404',
  (await getUp(privImg.data.url + '?invite=errado', tokD)) === 404);
const pinImg = await j('POST', `/api/rooms/${privId}/pin`,
  { messageId: pmImg.data.message.id }, tokC);
ok('v15: admin fixa; snapshot hasImage=true',
  pinImg.status === 200 && pinImg.data.pinnedMessage.hasImage === true);

// revogar invalida
ok('v15: admin revogar convite -> 403',
  (await j('DELETE', `/api/rooms/${privId}/invite`, undefined, tokC)).status === 403);
const revoke = await j('DELETE', `/api/rooms/${privId}/invite`, undefined, tokA);
ok('v15: dono revoga', revoke.status === 200 &&
  revoke.data.inviteCode === null && revoke.data.room.inviteCode === null);
ok('v15: revogado nao abre previa -> 404',
  (await j('GET', `/api/rooms/${privId}?invite=${code}`, undefined, tokE)).status === 404);
ok('v15: revogado nao entra -> 403',
  (await j('POST', `/api/rooms/${privId}/join`, { invite: code }, tokE)).status === 403);
ok('v15: imagem privada apos revogar -> 404',
  (await getUp(privImg.data.url + '?invite=' + code, tokD)) === 404);
ok('v15: admin pode sair', (await j('POST', `/api/rooms/${privId}/leave`, {}, tokC)).status === 200);
ok('v15: moderador pode sair', (await j('POST', `/api/rooms/${privId}/leave`, {}, tokB)).status === 200);

// canal publico: previa, moderador nao publica, admin publica
const ch = await j('POST', '/api/rooms',
  { kind: 'channel', name: 'Canal V15', visibility: 'public' }, tokA);
const chId = ch.data.room.id;
const chMsg = await j('POST', `/api/rooms/${chId}/messages`, { text: 'post do canal' }, tokA);
ok('v15: canal publico aparece na pesquisa de nao-membro',
  (await j('GET', '/api/rooms?q=Canal%20V15', undefined, tokD))
    .data.rooms.some(r => r.id === chId && r.preview === true && r.canJoin === true));
const chPreview = await j('GET', '/api/rooms/' + chId, undefined, tokD);
ok('v15: previa canal publico com mensagens + Entrar',
  chPreview.status === 200 && chPreview.data.room.preview === true &&
  chPreview.data.room.canJoin === true &&
  chPreview.data.messages.some(m => m.text === 'post do canal'));
ok('v15: join publico sem codigo entra',
  (await j('POST', `/api/rooms/${chId}/join`, {}, tokD)).data.room.preview === false);
await j('POST', `/api/rooms/${chId}/join`, {}, tokB);
await j('POST', `/api/rooms/${chId}/join`, {}, tokC);
await j('PATCH', `/api/rooms/${chId}/members/${idB}/role`, { role: 'moderator' }, tokA);
await j('PATCH', `/api/rooms/${chId}/members/${idC}/role`, { role: 'admin' }, tokA);
ok('v15: moderador NAO publica em canal -> 403',
  (await j('POST', `/api/rooms/${chId}/messages`, { text: 'mod postando' }, tokB)).status === 403);
const adminPost = await j('POST', `/api/rooms/${chId}/messages`,
  { text: 'post da admin' }, tokC);
ok('v15: admin publica em canal', adminPost.status === 201);
ok('v15: membro comum nao publica em canal -> 403',
  (await j('POST', `/api/rooms/${chId}/messages`, { text: 'oi' }, tokD)).status === 403);
ok('v15: membro comum apagar alheia no canal -> 403',
  (await j('DELETE', `/api/rooms/${chId}/messages/${adminPost.data.message.id}`, undefined, tokD)).status === 403);
ok('v15: moderador fixa no canal',
  (await j('POST', `/api/rooms/${chId}/pin`, { messageId: chMsg.data.message.id }, tokB)).status === 200);
ok('v15: moderador apaga alheia no canal',
  (await j('DELETE', `/api/rooms/${chId}/messages/${adminPost.data.message.id}`, undefined, tokB)).status === 200);
ok('v15: admin edita canal',
  (await j('PATCH', '/api/rooms/' + chId, { description: 'canal editado' }, tokC)).status === 200);
const chList = await j('GET', '/api/rooms?q=Canal%20V15', undefined, tokE);
ok('v15: lista traz pinnedMessage e inviteCode null p/ nao-dono',
  chList.data.rooms[0]?.pinnedMessage?.id === chMsg.data.message.id &&
  chList.data.rooms[0]?.inviteCode === null);

console.log(`\n${pass} passaram, ${fail} falharam`);
process.exit(fail ? 1 : 0);
