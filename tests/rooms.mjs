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
ok('health version=32 epoch', h.data.version === 32 && h.data.epoch === '20261226zero', JSON.stringify(h.data));

const regA = await j('POST', '/api/auth/register',
  { name: 'Ana Sala', username: 'ana_sala', email: 'ana@sala.dev', password: 'segredo1', birthDate: '1990-05-01' });
const regB = await j('POST', '/api/auth/register',
  { name: 'Beto Sala', username: 'beto_sala', email: 'beto@sala.dev', password: 'segredo2', birthDate: '1990-05-01' });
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
// @scorp e reservado no cadastro (409): a conta oficial ja existe
// em producao, entao o harness semeia a conta + sessao direto.
api.db.accounts.push({ id: 'u_oficial_sala', name: 'Scorp',
  username: 'scorp', email: 'oficial@sala.dev', bio: '', avatar: '',
  banner: '', location: '', website: '' });
api.syncUserIntoState(api.db.accounts.find(a => a.id === 'u_oficial_sala'));
const tokOf = await api.newSession('u_oficial_sala');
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
    email: 'cida@sala.dev', password: 'segredo4', birthDate: '1990-05-01' });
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
  { name: 'Davi Sala', username: 'davi_sala', email: 'davi@sala.dev', password: 'segredo5', birthDate: '1990-05-01' });
const regE = await j('POST', '/api/auth/register',
  { name: 'Eva Sala', username: 'eva_sala', email: 'eva@sala.dev', password: 'segredo6', birthDate: '1990-05-01' });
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
  privPreview.data.room.pinnedMessage === null &&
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
// v16: moderador edita nome/desc/foto, mas nao visibilidade/handle
const modEdit = await j('PATCH', '/api/rooms/' + privId,
  { name: 'Clube do Moderador', description: 'desc do mod' }, tokB);
ok('v16: moderador edita nome e descrição', modEdit.status === 200 &&
  modEdit.data.room.name === 'Clube do Moderador' &&
  modEdit.data.room.description === 'desc do mod');
ok('v16: moderador mudar visibilidade -> 403',
  (await j('PATCH', '/api/rooms/' + privId, { visibility: 'public' }, tokB)).status === 403);
ok('v16: moderador mudar handle -> 403 (sem aplicar nome junto)',
  (await j('PATCH', '/api/rooms/' + privId,
    { name: 'Não Aplica', handle: 'clube_mod' }, tokB)).status === 403 &&
  (await j('GET', '/api/rooms/' + privId, undefined, tokA)).data.room.name === 'Clube do Moderador');
await j('PATCH', '/api/rooms/' + privId,
  { name: 'Clube Privado V15', description: '' }, tokA);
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
ok('v15: lista pinnedMessage/inviteCode null p/ nao-membro',
  chList.data.rooms[0]?.pinnedMessage === null &&
  chList.data.rooms[0]?.inviteCode === null);


// ---- v16: apelido, moderador, mensagens ricas, interações, figurinha ----
const g16 = await j('POST', '/api/rooms',
  { kind: 'group', name: 'Sala V16', visibility: 'public' }, tokA);
const g16id = g16.data.room.id;
await j('POST', `/api/rooms/${g16id}/join`, {}, tokB);
await j('POST', `/api/rooms/${g16id}/join`, {}, tokC);
await j('PATCH', `/api/rooms/${g16id}/members/${idB}/role`,
  { role: 'moderator' }, tokA);
const lastText = async (roomId, token = tokA) =>
  (await j('GET', '/api/rooms/' + roomId, undefined, token))
    .data.room.lastMessage?.text;

// apelido (mensagem antiga ganha apelido/cargo atuais)
const mAntesNick = await j('POST', `/api/rooms/${g16id}/messages`,
  { text: 'antes do apelido' }, tokC);
ok('v16: sem apelido, authorNickname null e authorRole member',
  mAntesNick.data.message.authorNickname === null &&
  mAntesNick.data.message.authorRole === 'member' &&
  mAntesNick.data.message.kind === 'text');
const nick1 = await j('PATCH', `/api/rooms/${g16id}/members/${idC}/nickname`,
  { nickname: '  Cidinha  ' }, tokB);
ok('v16: moderador põe apelido (trim)', nick1.status === 200 &&
  nick1.data.member.nickname === 'Cidinha' &&
  nick1.data.member.handle === 'cida_sala', JSON.stringify(nick1.data));
const detNick = await j('GET', '/api/rooms/' + g16id, undefined, tokA);
ok('v16: apelido na lista de membros + busca por apelido',
  detNick.data.members.find(m => m.id === idC)?.nickname === 'Cidinha' &&
  (await j('GET', `/api/rooms/${g16id}?membersQ=cidinha`, undefined, tokA))
    .data.members.length === 1);
const msgsNick = await j('GET', `/api/rooms/${g16id}/messages`, undefined, tokA);
const antigaNick = msgsNick.data.messages.find(m => m.id === mAntesNick.data.message.id);
ok('v16: mensagem antiga mostra apelido/cargo atuais',
  antigaNick.authorNickname === 'Cidinha' && antigaNick.authorRole === 'member');
ok('v16: membro comum mudar apelido -> 403',
  (await j('PATCH', `/api/rooms/${g16id}/members/${idB}/nickname`,
    { nickname: 'Betão' }, tokC)).status === 403);
ok('v16: apelido no dono -> 403',
  (await j('PATCH', `/api/rooms/${g16id}/members/${idA}/nickname`,
    { nickname: 'Chefa' }, tokB)).status === 403);
ok('v16: apelido >32 -> 400',
  (await j('PATCH', `/api/rooms/${g16id}/members/${idC}/nickname`,
    { nickname: 'x'.repeat(33) }, tokA)).status === 400);
ok('v16: apelido de não-membro da sala -> 404',
  (await j('PATCH', `/api/rooms/${g16id}/members/${idD}/nickname`,
    { nickname: 'Davi' }, tokA)).status === 404);
ok('v16: não-membro mudar apelido em público -> 403',
  (await j('PATCH', `/api/rooms/${g16id}/members/${idC}/nickname`,
    { nickname: 'X' }, tokD)).status === 403);
ok('v16: não-membro mudar apelido em privado -> 404',
  (await j('PATCH', `/api/rooms/${privId}/members/${idA}/nickname`,
    { nickname: 'X' }, tokD)).status === 404);
const nickOff = await j('PATCH', `/api/rooms/${g16id}/members/${idC}/nickname`,
  { nickname: '' }, tokA);
ok('v16: apelido vazio remove', nickOff.status === 200 &&
  nickOff.data.member.nickname === null);
await j('PATCH', `/api/rooms/${g16id}/members/${idC}/nickname`,
  { nickname: 'Cidinha' }, tokA);
const nickNull = await j('PATCH', `/api/rooms/${g16id}/members/${idC}/nickname`,
  { nickname: null }, tokB);
ok('v16: apelido null remove', nickNull.status === 200 &&
  nickNull.data.member.nickname === null);
await j('PATCH', `/api/rooms/${g16id}/members/${idC}/nickname`,
  { nickname: 'Cidinha' }, tokA);

// moderador troca foto da sala
const fotoMod = await upRaw(png1x1, 'image/png', tokB);
const modFoto = await j('PATCH', '/api/rooms/' + g16id,
  { photoUrl: fotoMod.data.url }, tokB);
ok('v16: moderador troca foto da sala', modFoto.status === 200 &&
  modFoto.data.room.photoUrl === fotoMod.data.url);

// arquivo / áudio / vídeo
const upFile = await chatUp(tokA, 'application/pdf', 4096);
const mFile = await j('POST', `/api/rooms/${g16id}/messages`,
  { kind: 'file', attachmentUrl: upFile.data.url,
    attachmentName: 'relatorio.pdf', text: 'segue o relatório' }, tokA);
ok('v16: mensagem de arquivo c/ legenda',
  mFile.status === 201 && mFile.data.message.kind === 'file' &&
  mFile.data.message.attachment.name === 'relatorio.pdf' &&
  mFile.data.message.attachment.size === 4096 &&
  mFile.data.message.attachment.mime === 'application/pdf' &&
  mFile.data.message.text === 'segue o relatório', JSON.stringify(mFile.data));
ok('v16: lastMessage arquivo', (await lastText(g16id)) === 'Arquivo · relatorio.pdf');
ok('v16: membro lê anexo da sala', (await getUp(upFile.data.url, tokB)) === 200);
const upExe = await chatUp(tokA, 'application/octet-stream', 100);
ok('v16: executável por nome -> 400',
  (await j('POST', `/api/rooms/${g16id}/messages`,
    { kind: 'file', attachmentUrl: upExe.data.url, attachmentName: 'virus.exe' },
    tokA)).status === 400);
const upExeMime = await chatUp(tokA, 'application/x-msdownload', 100);
ok('v16: executável por mime -> 400',
  (await j('POST', `/api/rooms/${g16id}/messages`,
    { kind: 'file', attachmentUrl: upExeMime.data.url, attachmentName: 'x.bin' },
    tokA)).status === 400);
ok('v16: anexo inexistente -> 400',
  (await j('POST', `/api/rooms/${g16id}/messages`,
    { kind: 'file', attachmentUrl: '/api/uploads/00000000000000000000' },
    tokA)).status === 400);
// tetos: meta.size sintético (é a fonte do teto) p/ não subir MBs no teste
const fakeSize = (url, size) => {
  api.db.uploads[url.split('/').pop()].size = size;
};
const upFileBig = await chatUp(tokA, 'application/pdf', 100);
fakeSize(upFileBig.data.url, 10_000_001);
ok('v16: arquivo >10MB -> 413',
  (await j('POST', `/api/rooms/${g16id}/messages`,
    { kind: 'file', attachmentUrl: upFileBig.data.url, attachmentName: 'g.pdf' },
    tokA)).status === 413);
const upAudio = await chatUp(tokB, 'audio/ogg', 2048);
const mAudio = await j('POST', `/api/rooms/${g16id}/messages`,
  { kind: 'audio', attachmentUrl: upAudio.data.url,
    attachmentName: 'audio.ogg', durationSec: 12.5 }, tokB);
ok('v16: mensagem de áudio c/ duração', mAudio.status === 201 &&
  mAudio.data.message.kind === 'audio' &&
  mAudio.data.message.attachment.durationSec === 12.5 &&
  mAudio.data.message.authorRole === 'moderator');
ok('v16: lastMessage áudio', (await lastText(g16id)) === 'Áudio');
const upAudioBig = await chatUp(tokB, 'audio/ogg', 100);
fakeSize(upAudioBig.data.url, 5_000_001);
ok('v16: áudio >5MB -> 413',
  (await j('POST', `/api/rooms/${g16id}/messages`,
    { kind: 'audio', attachmentUrl: upAudioBig.data.url }, tokB)).status === 413);
const upNaoAudio = await chatUp(tokB, 'text/plain', 100);
ok('v16: áudio com mime errado -> 400',
  (await j('POST', `/api/rooms/${g16id}/messages`,
    { kind: 'audio', attachmentUrl: upNaoAudio.data.url }, tokB)).status === 400);
const upVideo = await chatUp(tokA, 'video/mp4', 8192);
const mVideo = await j('POST', `/api/rooms/${g16id}/messages`,
  { kind: 'video', attachmentUrl: upVideo.data.url,
    attachmentName: 'clipe.mp4', durationSec: 30 }, tokA);
ok('v16: mensagem de vídeo', mVideo.status === 201 &&
  mVideo.data.message.kind === 'video' &&
  mVideo.data.message.attachment.mime === 'video/mp4');
ok('v16: lastMessage vídeo', (await lastText(g16id)) === 'Vídeo');
const upVideoBig = await chatUp(tokA, 'video/mp4', 100);
fakeSize(upVideoBig.data.url, 15_000_001);
ok('v16: vídeo >15MB -> 413',
  (await j('POST', `/api/rooms/${g16id}/messages`,
    { kind: 'video', attachmentUrl: upVideoBig.data.url }, tokA)).status === 413);
ok('v16: durationSec fora da faixa -> 400',
  (await j('POST', `/api/rooms/${g16id}/messages`,
    { kind: 'video', attachmentUrl: upVideo.data.url, durationSec: 3601 },
    tokA)).status === 400);
// anexo em sala privada: não-membro não lê
const upPrivFile = await chatUp(tokA, 'application/pdf', 512);
await j('POST', `/api/rooms/${privId}/messages`,
  { kind: 'file', attachmentUrl: upPrivFile.data.url, attachmentName: 'segredo.pdf' },
  tokA);
ok('v16: anexo privado sem acesso -> 404',
  (await getUp(upPrivFile.data.url, tokD)) === 404);
ok('v16: dono lê anexo privado', (await getUp(upPrivFile.data.url, tokA)) === 200);
ok('v16: anexo de outra sala -> 403',
  (await j('POST', `/api/rooms/${g16id}/messages`,
    { kind: 'file', attachmentUrl: upPrivFile.data.url, attachmentName: 'segredo.pdf' },
    tokA)).status === 403);
// apagar mensagem de arquivo apaga o upload
const upDel = await chatUp(tokA, 'application/pdf', 256);
const mDelFile = await j('POST', `/api/rooms/${g16id}/messages`,
  { kind: 'file', attachmentUrl: upDel.data.url, attachmentName: 'apagar.pdf' }, tokA);
await j('DELETE', `/api/rooms/${g16id}/messages/${mDelFile.data.message.id}`,
  undefined, tokA);
ok('v16: apagar mensagem apaga anexo -> 404',
  (await getUp(upDel.data.url, tokA)) === 404);

// localização
const mLoc = await j('POST', `/api/rooms/${g16id}/messages`,
  { kind: 'location', location: { lat: -3.7319, lng: -38.5267, accuracy: 12 } },
  tokB);
ok('v16: mensagem de localização sem texto', mLoc.status === 201 &&
  mLoc.data.message.kind === 'location' &&
  mLoc.data.message.location.lat === -3.7319 &&
  mLoc.data.message.location.accuracy === 12);
ok('v16: lastMessage localização', (await lastText(g16id)) === 'Localização');
ok('v16: latitude fora da faixa -> 400',
  (await j('POST', `/api/rooms/${g16id}/messages`,
    { kind: 'location', location: { lat: 91, lng: 0 } }, tokB)).status === 400);
ok('v16: kind inválido -> 400',
  (await j('POST', `/api/rooms/${g16id}/messages`,
    { kind: 'holograma', text: 'oi' }, tokA)).status === 400);
ok('v16: não-membro postar rica em público -> 403',
  (await j('POST', `/api/rooms/${g16id}/messages`,
    { kind: 'location', location: { lat: 0, lng: 0 } }, tokD)).status === 403);

// enquete: quiz, showVoters, troca de voto
const mPoll = await j('POST', `/api/rooms/${g16id}/messages`,
  { kind: 'poll', poll: { question: 'Qual a capital do Ceará?',
      description: 'quiz rápido', options: ['Recife', 'Fortaleza', 'Natal'],
      showVoters: true, correctIndexes: [1], durationMin: 60 } }, tokA);
ok('v16: enquete criada c/ closesAt', mPoll.status === 201 &&
  mPoll.data.message.kind === 'poll' &&
  mPoll.data.message.poll.options.length === 3 &&
  !!mPoll.data.message.poll.closesAt &&
  mPoll.data.message.poll.totalVotes === 0 &&
  mPoll.data.message.poll.myVotes.length === 0,
  JSON.stringify(mPoll.data));
ok('v16: lastMessage enquete',
  (await lastText(g16id)) === 'Enquete · Qual a capital do Ceará?');
const pollId = mPoll.data.message.id;
const optIds = mPoll.data.message.poll.options.map(o => o.id);
const pollAntes = (await j('GET', `/api/rooms/${g16id}/messages`, undefined, tokB))
  .data.messages.find(m => m.id === pollId);
ok('v16: gabarito escondido antes de votar',
  pollAntes.poll.correctIndexes === null);
const voto1 = await j('POST', `/api/rooms/${g16id}/messages/${pollId}/vote`,
  { optionIds: [optIds[0]] }, tokB);
ok('v16: voto conta e revela gabarito p/ quem votou',
  voto1.status === 200 && voto1.data.message.poll.totalVotes === 1 &&
  voto1.data.message.poll.myVotes[0] === optIds[0] &&
  JSON.stringify(voto1.data.message.poll.correctIndexes) === '[1]' &&
  voto1.data.message.poll.options[0].voters[0].handle === 'beto_sala');
const votoTroca = await j('POST', `/api/rooms/${g16id}/messages/${pollId}/vote`,
  { optionIds: [optIds[1]] }, tokB);
ok('v16: troca de voto substitui (allowChange padrão)',
  votoTroca.status === 200 && votoTroca.data.message.poll.totalVotes === 1 &&
  votoTroca.data.message.poll.options[0].votes === 0 &&
  votoTroca.data.message.poll.options[1].votes === 1);
ok('v16: enquete simples com 2 opções -> 400',
  (await j('POST', `/api/rooms/${g16id}/messages/${pollId}/vote`,
    { optionIds: [optIds[0], optIds[1]] }, tokC)).status === 400);
ok('v16: votar opção inexistente -> 400',
  (await j('POST', `/api/rooms/${g16id}/messages/${pollId}/vote`,
    { optionIds: ['opt_nada'] }, tokC)).status === 400);
ok('v16: não-membro votar em público -> 403',
  (await j('POST', `/api/rooms/${g16id}/messages/${pollId}/vote`,
    { optionIds: [optIds[1]] }, tokD)).status === 403);
ok('v16: adicionar opção sem allowAdd -> 403',
  (await j('POST', `/api/rooms/${g16id}/messages/${pollId}/options`,
    { text: 'João Pessoa' }, tokB)).status === 403);
// enquete múltipla + allowAdd
const mPollMulti = await j('POST', `/api/rooms/${g16id}/messages`,
  { kind: 'poll', poll: { question: 'O que levar?',
      options: ['Água', 'Lanche'], multiple: true, allowAdd: true } }, tokA);
const pollMultiId = mPollMulti.data.message.id;
const multiIds = mPollMulti.data.message.poll.options.map(o => o.id);
const votoMulti = await j('POST',
  `/api/rooms/${g16id}/messages/${pollMultiId}/vote`,
  { optionIds: multiIds }, tokC);
ok('v16: voto múltiplo aceita 2 opções', votoMulti.status === 200 &&
  votoMulti.data.message.poll.myVotes.length === 2 &&
  votoMulti.data.message.poll.totalVotes === 2 &&
  votoMulti.data.message.poll.voterCount === 1);
ok('v16: showVoters false não expõe voters',
  !('voters' in votoMulti.data.message.poll.options[0]));
const addOpt = await j('POST',
  `/api/rooms/${g16id}/messages/${pollMultiId}/options`,
  { text: 'Protetor solar' }, tokB);
ok('v16: allowAdd adiciona opção', addOpt.status === 200 &&
  addOpt.data.message.poll.options.length === 3);
ok('v16: opção duplicada -> 400',
  (await j('POST', `/api/rooms/${g16id}/messages/${pollMultiId}/options`,
    { text: 'água' }, tokB)).status === 400);
// allowChange false + enquete fechada
const mPollTrava = await j('POST', `/api/rooms/${g16id}/messages`,
  { kind: 'poll', poll: { question: 'Sim ou não?', options: ['Sim', 'Não'],
      allowChange: false } }, tokA);
const travaIds = mPollTrava.data.message.poll.options.map(o => o.id);
await j('POST', `/api/rooms/${g16id}/messages/${mPollTrava.data.message.id}/vote`,
  { optionIds: [travaIds[0]] }, tokB);
ok('v16: allowChange=false, segundo voto -> 403',
  (await j('POST', `/api/rooms/${g16id}/messages/${mPollTrava.data.message.id}/vote`,
    { optionIds: [travaIds[1]] }, tokB)).status === 403);
const mPollFechada = await j('POST', `/api/rooms/${g16id}/messages`,
  { kind: 'poll', poll: { question: 'Já era?', options: ['Era', 'Não era'],
      correctIndexes: [0], durationMin: 60 } }, tokA);
api.roomMsgs.get(g16id).find(m => m.id === mPollFechada.data.message.id)
  .poll.closesAt = new Date(Date.now() - 1000).toISOString();
const fechadaIds = mPollFechada.data.message.poll.options.map(o => o.id);
ok('v16: votar em enquete encerrada -> 403',
  (await j('POST', `/api/rooms/${g16id}/messages/${mPollFechada.data.message.id}/vote`,
    { optionIds: [fechadaIds[0]] }, tokB)).status === 403);
const fechadaOut = (await j('GET', `/api/rooms/${g16id}/messages`, undefined, tokB))
  .data.messages.find(m => m.id === mPollFechada.data.message.id);
ok('v16: encerrada revela gabarito mesmo sem votar',
  fechadaOut.poll.closed === true &&
  JSON.stringify(fechadaOut.poll.correctIndexes) === '[0]');
ok('v16: enquete com 1 opção -> 400',
  (await j('POST', `/api/rooms/${g16id}/messages`,
    { kind: 'poll', poll: { question: 'Q?', options: ['Só uma'] } }, tokA)).status === 400);
ok('v16: enquete com opção repetida -> 400',
  (await j('POST', `/api/rooms/${g16id}/messages`,
    { kind: 'poll', poll: { question: 'Q?', options: ['A', 'a'] } }, tokA)).status === 400);
ok('v16: votar em mensagem que não é enquete -> 400',
  (await j('POST', `/api/rooms/${g16id}/messages/${mAntesNick.data.message.id}/vote`,
    { optionIds: ['x'] }, tokB)).status === 400);
// enquete em privado: não-membro 404
const mPollPriv = await j('POST', `/api/rooms/${privId}/messages`,
  { kind: 'poll', poll: { question: 'Segredo?', options: ['Sim', 'Não'] } }, tokA);
ok('v16: não-membro votar em privado -> 404',
  (await j('POST',
    `/api/rooms/${privId}/messages/${mPollPriv.data.message.id}/vote`,
    { optionIds: [mPollPriv.data.message.poll.options[0].id] }, tokD)).status === 404);
// assinante de canal vota/marca sem publicar (chId: D é member)
const mPollCanal = await j('POST', `/api/rooms/${chId}/messages`,
  { kind: 'poll', poll: { question: 'Próximo aviso?', options: ['Hoje', 'Amanhã'] } },
  tokA);
ok('v16: dono publica enquete no canal', mPollCanal.status === 201);
ok('v16: assinante de canal vota',
  (await j('POST', `/api/rooms/${chId}/messages/${mPollCanal.data.message.id}/vote`,
    { optionIds: [mPollCanal.data.message.poll.options[0].id] }, tokD)).status === 200);

// checklist
const mCheck = await j('POST', `/api/rooms/${g16id}/messages`,
  { kind: 'checklist', checklist: { title: 'Compras da festa',
      items: ['Refrigerante', 'Gelo', 'Carvão'] } }, tokA);
ok('v16: checklist criada', mCheck.status === 201 &&
  mCheck.data.message.kind === 'checklist' &&
  mCheck.data.message.checklist.items.length === 3 &&
  mCheck.data.message.checklist.items[0].doneBy === null);
ok('v16: lastMessage lista', (await lastText(g16id)) === 'Lista · Compras da festa');
const checkId = mCheck.data.message.id;
const itemIds = mCheck.data.message.checklist.items.map(i => i.id);
const marca = await j('POST', `/api/rooms/${g16id}/messages/${checkId}/check`,
  { itemId: itemIds[0] }, tokB);
ok('v16: marcar item guarda quem e quando',
  marca.status === 200 &&
  marca.data.message.checklist.items[0].doneBy === idB &&
  marca.data.message.checklist.items[0].doneByName === 'Beto Sala' &&
  !!marca.data.message.checklist.items[0].doneAt);
ok('v16: outro membro comum desmarcar -> 403',
  (await j('POST', `/api/rooms/${g16id}/messages/${checkId}/check`,
    { itemId: itemIds[0] }, tokC)).status === 403);
const desmarcaDono = await j('POST', `/api/rooms/${g16id}/messages/${checkId}/check`,
  { itemId: itemIds[0] }, tokA);
ok('v16: dono desmarca item alheio', desmarcaDono.status === 200 &&
  desmarcaDono.data.message.checklist.items[0].doneBy === null &&
  desmarcaDono.data.message.checklist.items[0].doneByName === null);
await j('POST', `/api/rooms/${g16id}/messages/${checkId}/check`,
  { itemId: itemIds[1] }, tokC);
const desmarcaProprio = await j('POST',
  `/api/rooms/${g16id}/messages/${checkId}/check`,
  { itemId: itemIds[1] }, tokC);
ok('v16: quem marcou desmarca o próprio', desmarcaProprio.status === 200 &&
  desmarcaProprio.data.message.checklist.items[1].doneBy === null);
ok('v16: item inexistente -> 404',
  (await j('POST', `/api/rooms/${g16id}/messages/${checkId}/check`,
    { itemId: 'item_nada' }, tokB)).status === 404);
ok('v16: não-membro marcar em público -> 403',
  (await j('POST', `/api/rooms/${g16id}/messages/${checkId}/check`,
    { itemId: itemIds[2] }, tokD)).status === 403);
ok('v16: checklist sem itens -> 400',
  (await j('POST', `/api/rooms/${g16id}/messages`,
    { kind: 'checklist', checklist: { title: 'Vazia', items: [] } },
    tokA)).status === 400);

// figurinha em sala (URL remota, servidor não baixa)
const mSticker = await j('POST', `/api/rooms/${g16id}/messages`,
  { kind: 'sticker',
    stickerUrl: 'https://media.giphy.com/media/abc123/giphy.gif',
    stickerSource: 'giphy' }, tokB);
ok('v16: figurinha giphy na sala', mSticker.status === 201 &&
  mSticker.data.message.kind === 'sticker' &&
  mSticker.data.message.stickerSource === 'giphy' &&
  mSticker.data.message.stickerUrl.includes('media.giphy.com'));
ok('v16: lastMessage figurinha', (await lastText(g16id)) === 'Figurinha');
ok('v16: figurinha subdomínio flye ok',
  (await j('POST', `/api/rooms/${g16id}/messages`,
    { kind: 'sticker', stickerUrl: 'https://cdn.flye.win/s/1.webp',
      stickerSource: 'flye' }, tokB)).status === 201);
ok('v16: figurinha host fora da lista -> 400',
  (await j('POST', `/api/rooms/${g16id}/messages`,
    { kind: 'sticker', stickerUrl: 'https://media.giphy.com.evil.com/x.gif',
      stickerSource: 'giphy' }, tokB)).status === 400);
ok('v16: figurinha http (sem s) -> 400',
  (await j('POST', `/api/rooms/${g16id}/messages`,
    { kind: 'sticker', stickerUrl: 'http://i.giphy.com/x.gif',
      stickerSource: 'giphy' }, tokB)).status === 400);
ok('v16: figurinha fonte não combina -> 400',
  (await j('POST', `/api/rooms/${g16id}/messages`,
    { kind: 'sticker', stickerUrl: 'https://i.imgflip.com/1.jpg',
      stickerSource: 'giphy' }, tokB)).status === 400);

// figurinha ao lado do nome (só Premium)
ok('v16: name-sticker sem Premium -> 403',
  (await j('PATCH', '/api/me/name-sticker',
    { url: 'https://i.giphy.com/x.gif', source: 'giphy' }, tokB)).status === 403);
ok('v16: name-sticker sem login -> 401',
  (await j('PATCH', '/api/me/name-sticker',
    { url: 'https://i.giphy.com/x.gif', source: 'giphy' })).status === 401);
const contaC = api.db.accounts.find(a => a.id === idC);
contaC.premiumTier = 'premium';
contaC.premiumExpiresAt = new Date(Date.now() + 30 * 86400000).toISOString();
ok('v16: name-sticker host inválido com Premium -> 400',
  (await j('PATCH', '/api/me/name-sticker',
    { url: 'https://evil.example/x.gif', source: 'giphy' }, tokC)).status === 400);
const nameSt = await j('PATCH', '/api/me/name-sticker',
  { url: 'https://cdn.flye.win/nome/cida.webp', source: 'flye' }, tokC);
ok('v16: Premium salva figurinha do nome', nameSt.status === 200 &&
  nameSt.data.nameSticker.source === 'flye' &&
  nameSt.data.nameSticker.url.includes('flye.win'));
ok('v16: /me expõe nameSticker',
  (await j('GET', '/api/auth/me', undefined, tokC)).data.user.nameSticker?.source === 'flye');
ok('v16: by-handle expõe nameSticker',
  (await j('GET', '/api/users/by-handle/cida_sala', undefined, tokA))
    .data.user.nameSticker?.source === 'flye');
const mComStickerNome = await j('POST', `/api/rooms/${g16id}/messages`,
  { text: 'olha minha figurinha' }, tokC);
ok('v16: authorNameSticker na mensagem + apelido junto',
  mComStickerNome.data.message.authorNameSticker?.source === 'flye' &&
  mComStickerNome.data.message.authorNickname === 'Cidinha');
ok('v16: nameSticker na lista de membros',
  (await j('GET', '/api/rooms/' + g16id, undefined, tokA))
    .data.members.find(m => m.id === idC)?.nameSticker?.source === 'flye');
contaC.premiumExpiresAt = new Date(Date.now() - 1000).toISOString();
ok('v16: Premium expirado não expõe nameSticker (me/by-handle/mensagem)',
  (await j('GET', '/api/auth/me', undefined, tokC)).data.user.nameSticker === null &&
  (await j('GET', '/api/users/by-handle/cida_sala', undefined, tokA))
    .data.user.nameSticker === null &&
  (await j('GET', `/api/rooms/${g16id}/messages`, undefined, tokA))
    .data.messages.find(m => m.id === mComStickerNome.data.message.id)
    .authorNameSticker === null);
contaC.premiumExpiresAt = new Date(Date.now() + 30 * 86400000).toISOString();
ok('v16: renovou Premium, figurinha guardada volta',
  (await j('GET', '/api/auth/me', undefined, tokC)).data.user.nameSticker?.source === 'flye');
const nameStOff = await j('PATCH', '/api/me/name-sticker', { url: null }, tokC);
ok('v16: url null remove figurinha do nome', nameStOff.status === 200 &&
  nameStOff.data.nameSticker === null &&
  (await j('GET', '/api/auth/me', undefined, tokC)).data.user.nameSticker === null);
await j('PATCH', '/api/me/name-sticker',
  { url: 'https://api.memestack.ai/s/1.png', source: 'memestack' }, tokC);
const nameStDel = await j('DELETE', '/api/me/name-sticker', undefined, tokC);
ok('v16: DELETE remove figurinha do nome', nameStDel.status === 200 &&
  nameStDel.data.nameSticker === null);

console.log(`\n${pass} passaram, ${fail} falharam`);
process.exit(fail ? 1 : 0);
