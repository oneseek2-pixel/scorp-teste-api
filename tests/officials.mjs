// Harness local do Worker: v39 contas oficiais da Scorp.
// Banco "antigo" igual ao real: @scorp dono do canal Scorp
// Atualizacoes, com post e seguidor; @italo e @empresas existem.
// Na subida: cria @s + 10 paises + 30 temas (douradas, afiliadas
// ao @s, seguindo @s/@italo/@empresas, travadas sem login), apaga
// @scorp migrando post/seguidor/canal/mensagem para @s, sem posts
// novos. Idempotente numa segunda subida sobre o mesmo storage.
// Rodar: node tests/officials.mjs
import { ScorpState } from '../worker/src/index.js';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; console.log('FALHA ' + name + (extra ? ' — ' + extra : '')); }
};

const EXPECTED = ['s',
  'scorpbrasil', 'scorpchina', 'scorprussia', 'scorpargentina',
  'scorpmexico', 'scorpcolombia', 'scorpchile', 'scorpperu',
  'scorpuruguai', 'scorpparaguai',
  'scorpcreator', 'scorpnoticias', 'scorpesportes', 'scorpmusica',
  'scorpgames', 'scorptech', 'scorpcinema', 'scorpmemes', 'scorplive',
  'scorpclips', 'scorpartigos', 'scorpcomunidades', 'scorpspaces',
  'scorppremium', 'scorpads', 'scorpsuporte', 'scorpajuda',
  'scorpseguranca', 'scorpdesenvolvedores', 'scorpdesign',
  'scorpfutebol', 'scorpanime', 'scorpseries', 'scorppodcasts',
  'scorpmoda', 'scorpculinaria', 'scorpviagens', 'scorpfotografia',
  'scorpartes', 'scorpcultura'];

const acc = (id, username, extra = {}) => ({ id, username,
  name: username, email: '', bio: '', avatar: '', banner: '', ...extra });
const store = new Map([
  ['db', {
    accounts: [
      acc('u_scorp_old', 'scorp', { name: 'Scorp',
        bio: 'Conta oficial da Scorp.' }),
      acc('u_italo', 'italo'),
      acc('u_empresas', 'empresas', { name: 'Scorp Empresas' }),
      acc('u_comum', 'comum_of'),
    ],
    sessions: {}, uploads: {},
    state: { posts: [{ id: 'p_scorp', authorId: 'u_scorp_old',
        text: 'post oficial antigo', createdAt: '2026-12-28T00:00:00.000Z' }],
      followEdges: { u_comum: ['u_scorp_old'] },
      users: [{ id: 'u_scorp_old', username: 'scorp', verified: 'gold' }] },
    updatedAt: new Date().toISOString(),
  }],
  ['rooms', { rooms: [{ id: 'room_atualizacoes', kind: 'channel',
    name: 'Scorp Atualizações', description: '', visibility: 'public',
    handle: 'scorp_atualizacoes', ownerId: 'u_scorp_old',
    photoUrl: null, pinnedMessage: null, inviteCode: null,
    lastMessage: null, nextSeq: 2, lastAtMs: 0,
    members: [{ id: 'u_scorp_old', role: 'owner', joinedAt: '2026-12-26T00:00:00.000Z' },
      { id: 'u_comum', role: 'member', joinedAt: '2026-12-26T00:00:00.000Z' }],
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:00:00.000Z' }] }],
  ['roommsgs:room_atualizacoes', [{ id: 'rm1', roomId: 'room_atualizacoes',
    authorId: 'u_scorp_old', authorHandle: 'scorp', kind: 'text',
    text: 'primeira atualizacao', at: '2026-12-26T00:00:00.000Z', seq: 1 }]],
]);
const makeCtx = () => {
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
  return ctx;
};
const ctx = makeCtx();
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

const health = await j('GET', '/api/health');
ok('health version=53', health.data.version === 53,
  JSON.stringify(health.data));
ok('41 contas oficiais criadas, @scorp apagada',
  EXPECTED.every(h => api.db.accounts.some(a => a.username === h)) &&
  !api.db.accounts.some(a => a.username === 'scorp') &&
  api.db.accounts.filter(a => a.officialScorp).length === 41,
  api.db.accounts.map(a => a.username).join(','));
ok('persistiu no storage',
  store.get('db').accounts.filter(a => a.officialScorp).length === 41 &&
  !store.get('db').accounts.some(a => a.username === 'scorp'));

const sRes = await j('GET', '/api/users/by-handle/s');
const s = sRes.data.user;
ok('@s dourado, oficial, logo no avatar, banner preto',
  sRes.status === 200 && s.verified === 'gold' && s.official === true &&
  s.avatar === 'https://scorp-teste.pages.dev/assets/logo.svg' &&
  s.bannerColor === '#000000' && s.banner.includes('%23000000') &&
  s.profileSticker?.type === 'logo' && s.affiliatedTo === null,
  JSON.stringify(s));
ok('@s segue @italo/@empresas (followingCount=2)',
  s.followingCount === 2, JSON.stringify(s));
ok('@scorp by-handle -> 404',
  (await j('GET', '/api/users/by-handle/scorp')).status === 404);
for (const h of ['scorp', 's', 'scorpbrasil', 'scorpnoticias']) {
  const chk = await j('GET', '/api/auth/check-username?username=' + h);
  ok('check-username @' + h + ' indisponivel/reservado',
    chk.data.available === false, JSON.stringify(chk.data));
}

let allGoldAffiliated = true, badSample = '';
for (const h of EXPECTED.slice(1)) {
  const r = await j('GET', '/api/users/by-handle/' + h);
  const u = r.data.user;
  if (!(r.status === 200 && u.verified === 'gold' && u.official === true &&
      u.affiliatedTo === 's' &&
      u.profileSticker?.type === 'affiliate' &&
      u.profileSticker?.handle === 's' &&
      u.avatar === 'https://scorp-teste.pages.dev/assets/logo.svg' &&
      u.bannerColor === '#000000' && u.followingCount === 3)) {
    allGoldAffiliated = false; badSample = h + ' ' + JSON.stringify(u);
  }
}
ok('40 oficiais douradas, afiliadas ao @s, seguindo 3',
  allGoldAffiliated, badSample);

const state = await j('GET', '/api/state');
const fe = state.data.followEdges || {};
const idOf = (h) => api.db.accounts.find(a => a.username === h).id;
ok('followEdges: oficiais -> s/italo/empresas',
  EXPECTED.slice(1).every(h => {
    const edges = fe[idOf(h)] || [];
    return [idOf('s'), idOf('italo'), idOf('empresas')]
      .every(t => edges.includes(t));
  }));
ok('seguidor do @scorp migrou p/ @s',
  (fe.u_comum || []).includes(idOf('s')) &&
  !(fe.u_comum || []).includes('u_scorp_old'));
ok('post do @scorp migrou p/ @s + 42 seeds de categoria v45/v46/v48/v49/v50/v51/v52/v53',
  state.data.posts.length === 43 &&
  state.data.posts.some(p => p.id === 'p_scorp' &&
    p.authorId === idOf('s')) &&
  state.data.posts.filter(p =>
    p.id.startsWith('p_cat_20261230_') && p.categoryFeed &&
    !p.sourceCredit).length === 42,
  JSON.stringify(state.data.posts));
ok('state sem segredo (hash/salt/pwAlgo) e sem @scorp',
  !/hash|salt|pwAlgo|locked-official/.test(JSON.stringify(state.data)) &&
  !state.data.users.some(u => u.username === 'scorp'));
ok('state traz as 41 oficiais douradas',
  EXPECTED.every(h => state.data.users.some(u =>
    u.username === h && u.verified === 'gold')));

// Canal preservado, dono @s, dourado; mensagem antiga vira do @s.
const room = store.get('rooms').rooms[0];
ok('canal Scorp Atualizacoes preservado, dono @s',
  room.ownerId === idOf('s') &&
  room.members.some(m => m.id === idOf('s') && m.role === 'owner') &&
  room.members.some(m => m.id === 'u_comum'));
const reg = await j('POST', '/api/auth/register',
  { name: 'Leitor', username: 'leitor_of', email: 'leitor@of.dev',
    password: 'segredo1', birthDate: '1990-05-01' });
ok('cadastro comum p/ ler canal', reg.status === 200,
  JSON.stringify(reg.data));
const roomsList = await j('GET', '/api/rooms?q=scorp', undefined,
  reg.data.token);
const canal = (roomsList.data.rooms || [])
  .find(r => r.id === 'room_atualizacoes');
ok('canal na busca: dono @s, selo dourado',
  canal && canal.owner?.handle === 's' && canal.verified === 'gold',
  JSON.stringify(canal));
await j('POST', '/api/rooms/room_atualizacoes/join', {}, reg.data.token);
const msgs = await j('GET', '/api/rooms/room_atualizacoes/messages',
  undefined, reg.data.token);
ok('mensagem antiga do canal agora e do @s',
  (msgs.data.messages || []).some(m => m.authorHandle === 's'),
  JSON.stringify(msgs.data));

// Travadas: login nao funciona; ninguem pega os handles.
ok('login @s -> 401 (travada)',
  (await j('POST', '/api/auth/login',
    { identifier: 's', password: 'qualquer1' })).status === 401);
ok('login @scorpbrasil -> 401 (travada)',
  (await j('POST', '/api/auth/login',
    { identifier: 'scorpbrasil', password: 'qualquer1' })).status === 401);
ok('cadastro @scorpnoticias -> 409',
  (await j('POST', '/api/auth/register',
    { name: 'X', username: 'scorpnoticias', email: 'x@of.dev',
      password: 'segredo1', birthDate: '1990-05-01' })).status === 409);
ok('renomear p/ @scorp -> 409 reservado',
  (await j('PATCH', '/api/auth/username', { username: 'scorp' },
    reg.data.token)).status === 409);
// Sync nao forja oficial/afiliado.
await j('PUT', '/api/state', { users: [{ id: reg.data.user.id,
  username: 'leitor_of', official: true, officialScorp: true,
  affiliatedTo: 's', verified: 'gold' }] }, reg.data.token);
const leitor = await j('GET', '/api/users/by-handle/leitor_of');
ok('sync nao forja oficial/afiliado/dourado',
  leitor.data.user.official === false &&
  leitor.data.user.affiliatedTo === null &&
  leitor.data.user.verified === 'none', JSON.stringify(leitor.data));

// Idempotencia: segunda subida sobre o mesmo storage nao duplica.
const ctx2 = makeCtx();
const api2 = new ScorpState(ctx2, {});
await ctx2._init;
ok('segunda subida: 41 oficiais, sem @scorp, canal do @s',
  api2.db.accounts.filter(a => a.officialScorp).length === 41 &&
  !api2.db.accounts.some(a => a.username === 'scorp') &&
  store.get('rooms').rooms[0].ownerId === idOf('s') &&
  (api2.db.state.followEdges[idOf('scorpbrasil')] || []).length === 3 &&
  api2.db.state.posts.length === 43);

console.log(`\n${pass}/${pass + fail} checks`);
process.exit(fail ? 1 : 0);
