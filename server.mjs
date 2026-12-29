// Scørp TEST API — reescrita mínima a partir do contrato do bundle.
// Ambiente de teste: contas/posts daqui NÃO vão para produção.
// Zero dependências. Senhas: scrypt.
// PERSISTÊNCIA (v3): o disco do Render free é efêmero (/tmp some no reinício,
// foi isso que fez app e site parecerem desconectados). Com as envs abaixo o
// banco inteiro é salvo fora do Render e recarregado na subida:
//   GITHUB_TOKEN + GITHUB_DATA_REPO=oneseek2-pixel/scorp-teste-data (repo PRIVADO)
//   ou SUPABASE_URL + SUPABASE_SERVICE_KEY (tabela scorp_test_kv, ver supabase.sql)
// Sem env, cai no arquivo local DATA_FILE (descartável, como antes).
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
// API do X: só estudo/documento (X-API.md) — NÃO integrada na Scørp.

const PORT = process.env.PORT || 8787;
const DATA_FILE = process.env.DATA_FILE || new URL('./data.json', import.meta.url).pathname;

const emptyState = () => ({
  currentUserId: '', users: [], followingIds: [], followEdges: {},
  closeFriendIds: [], closeFriendOfIds: [], mutedUserIds: [], blockedUserIds: [],
  hiddenPostIds: [], hiddenTrendIds: [], deletedPostIds: [], deletedSpaceIds: [],
  deletedListIds: [], deletedMessageIds: [], clearedConversations: {},
  posts: [], eliminatedPosts: [], notifications: [], conversations: [],
  spaces: [], communities: [], lists: [], trends: [], bookmarkFolders: [],
  drafts: [], scheduledPosts: [], recentSearches: [], settings: {},
  creatorSubscriptions: [], creatorTips: [], creatorPayouts: [],
  userPreferences: {}, liveStudio: {},
});

const GH_TOKEN = process.env.GITHUB_TOKEN || '';
const GH_REPO = process.env.GITHUB_DATA_REPO || ''; // ex.: oneseek2-pixel/scorp-teste-data (PRIVADO)
const GH_PATH = process.env.GITHUB_DATA_PATH || 'db.json';
const GH_API = (process.env.GITHUB_API_BASE || 'https://api.github.com').replace(/\/$/, '');
const SB_URL = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SB_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_ANON_KEY || '';
const PERSIST = GH_TOKEN && GH_REPO ? 'github' : (SB_URL && SB_KEY ? 'supabase' : 'arquivo-local-descartavel');
let persistError = null, lastPersistAt = null;

let db;
try { db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); }
catch { db = { accounts: [], sessions: {}, state: emptyState(), updatedAt: new Date().toISOString(), uploads: {} }; }
if (!db.state) db.state = emptyState();
db.accounts = db.accounts || []; db.sessions = db.sessions || {}; db.uploads = db.uploads || {};

async function ghLoad() {
  const r = await fetch(`${GH_API}/repos/${GH_REPO}/contents/${GH_PATH}`,
    { headers: { Authorization: `Bearer ${GH_TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'scorp-teste-api' } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`GitHub load ${r.status}`);
  const j = await r.json();
  return { sha: j.sha, data: JSON.parse(Buffer.from(j.content, 'base64').toString('utf8')) };
}
let ghSha = null;
async function ghSave(attempt = 0) {
  const body = { message: 'scorp teste: persistir banco', content: Buffer.from(JSON.stringify(db)).toString('base64'),
    ...(ghSha ? { sha: ghSha } : {}) };
  const r = await fetch(`${GH_API}/repos/${GH_REPO}/contents/${GH_PATH}`,
    { method: 'PUT', headers: { Authorization: `Bearer ${GH_TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'scorp-teste-api', 'Content-Type': 'application/json' },
      body: JSON.stringify(body) });
  if ((r.status === 409 || r.status === 422) && attempt < 3) { const cur = await ghLoad(); ghSha = cur?.sha || null; return ghSave(attempt + 1); }
  if (!r.ok) throw new Error(`GitHub save ${r.status}`);
  ghSha = (await r.json()).content?.sha || ghSha;
}
async function sbLoad() {
  const r = await fetch(`${SB_URL}/rest/v1/scorp_test_kv?id=eq.main&select=data`,
    { headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` } });
  if (!r.ok) throw new Error(`Supabase load ${r.status}`);
  const rows = await r.json();
  return rows[0]?.data || null;
}
async function sbSave() {
  const r = await fetch(`${SB_URL}/rest/v1/scorp_test_kv`, { method: 'POST',
    headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates' },
    body: JSON.stringify({ id: 'main', data: db, updated_at: new Date().toISOString() }) });
  if (!r.ok) throw new Error(`Supabase save ${r.status}`);
}
// Carrega o banco persistente ANTES de abrir a porta: reinício não perde nada.
try {
  if (PERSIST === 'github') { const got = await ghLoad(); if (got?.data?.accounts) { db = got.data; ghSha = got.sha; } }
  else if (PERSIST === 'supabase') { const got = await sbLoad(); if (got?.accounts) db = got; }
  db.state = { ...emptyState(), ...(db.state || {}) };
  db.accounts = db.accounts || []; db.sessions = db.sessions || {}; db.uploads = db.uploads || {};
  console.log(`persistência: ${PERSIST} · contas=${db.accounts.length} posts=${db.state.posts.length}`);
} catch (e) { persistError = String(e.message || e); console.error('persistência falhou ao carregar:', persistError); }

let saveTimer = null, saving = false, saveAgain = false;
async function persistNow() {
  if (PERSIST === 'arquivo-local-descartavel') return;
  if (saving) { saveAgain = true; return; }
  saving = true;
  try { if (PERSIST === 'github') await ghSave(); else await sbSave();
    lastPersistAt = new Date().toISOString(); persistError = null; }
  catch (e) { persistError = String(e.message || e); console.error('persistência falhou ao salvar:', persistError); }
  finally { saving = false; if (saveAgain) { saveAgain = false; persistNow(); } }
}
const save = () => { db.updatedAt = new Date().toISOString();
  try { fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify(db)); fs.renameSync(DATA_FILE + '.tmp', DATA_FILE); } catch {}
  clearTimeout(saveTimer); saveTimer = setTimeout(persistNow, 1500); };

const hashPw = (pw, salt = crypto.randomBytes(16).toString('hex')) =>
  ({ salt, hash: crypto.scryptSync(pw, salt, 64).toString('hex') });
const randomHex = (n) => crypto.randomBytes(n).toString('hex');
const checkPw = (pw, a) => { if (!a || a.pwAlgo === 'locked-official') return false;
  try { return crypto.timingSafeEqual(
  Buffer.from(crypto.scryptSync(pw, a.salt, 64).toString('hex')), Buffer.from(a.hash)); }
  catch { return false; } };
// v39 (dono 29/12 20:37): contas OFICIAIS da Scorp, assumidas como
// oficiais (nome/bio claros, nada de fingir pessoa). @s e a conta
// principal (logo no avatar, banner preto, selo dourado); @scorp e
// apagada e suas referencias (posts, seguidores, canal Scorp
// Atualizacoes, salas) migram para @s. +10 por pais (sem EUA) e
// +30 por tema, todas douradas, afiliadas ao @s (profileSticker
// affiliate + affiliatedTo) e seguindo @s/@italo/@empresas; @s
// segue @italo/@empresas. Contas travadas: pwAlgo locked-official
// com hash aleatorio nao registrado (checkPw sempre false), sem
// login utilizavel e sem senha conhecida/registrada. Sem posts
// novos (nao poluir o feed). Migracao idempotente no load.
const OFFICIAL_LOGO_URL = 'https://scorp-teste.pages.dev/assets/logo.svg';
const OFFICIAL_BANNER_BLACK = 'data:image/svg+xml;utf8,' +
  encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" ' +
    'width="1500" height="500"><rect width="1500" height="500" ' +
    'fill="#000000"/></svg>');
const OFFICIAL_ACCOUNTS = [
  ['s', 'Scorp', 'Conta oficial da Scorp.', ''],
  ['scorpbrasil', 'Scorp Brasil', 'Conta oficial da Scorp no Brasil.', 'Brasil'],
  ['scorpchina', 'Scorp 中国', 'Scorp 中国官方账号。', '中国'],
  ['scorprussia', 'Scorp Россия', 'Официальный аккаунт Scorp в России.', 'Россия'],
  ['scorpargentina', 'Scorp Argentina', 'Cuenta oficial de Scorp en Argentina.', 'Argentina'],
  ['scorpmexico', 'Scorp México', 'Cuenta oficial de Scorp en México.', 'México'],
  ['scorpcolombia', 'Scorp Colombia', 'Cuenta oficial de Scorp en Colombia.', 'Colombia'],
  ['scorpchile', 'Scorp Chile', 'Cuenta oficial de Scorp en Chile.', 'Chile'],
  ['scorpperu', 'Scorp Perú', 'Cuenta oficial de Scorp en Perú.', 'Perú'],
  ['scorpuruguai', 'Scorp Uruguay', 'Cuenta oficial de Scorp en Uruguay.', 'Uruguay'],
  ['scorpparaguai', 'Scorp Paraguay', 'Cuenta oficial de Scorp en Paraguay.', 'Paraguay'],
  ['scorpcreator', 'Scorp Creator', 'Conta oficial da Scorp para criadores.', ''],
  ['scorpnoticias', 'Scorp Notícias', 'Notícias e novidades oficiais da Scorp.', ''],
  ['scorpesportes', 'Scorp Esportes', 'Conta oficial da Scorp sobre esportes.', ''],
  ['scorpmusica', 'Scorp Música', 'Conta oficial da Scorp sobre música.', ''],
  ['scorpgames', 'Scorp Games', 'Conta oficial da Scorp sobre games.', ''],
  ['scorptech', 'Scorp Tech', 'Tecnologia e produto: conta oficial da Scorp.', ''],
  ['scorpcinema', 'Scorp Cinema', 'Conta oficial da Scorp sobre cinema.', ''],
  ['scorpmemes', 'Scorp Memes', 'Memes oficiais da Scorp.', ''],
  ['scorplive', 'Scorp Live', 'Ao vivo na Scorp: conta oficial.', ''],
  ['scorpclips', 'Scorp Clips', 'Clipes oficiais da Scorp.', ''],
  ['scorpartigos', 'Scorp Artigos', 'Artigos oficiais da Scorp.', ''],
  ['scorpcomunidades', 'Scorp Comunidades', 'Comunidades oficiais da Scorp.', ''],
  ['scorpspaces', 'Scorp Spaces', 'Spaces oficiais da Scorp.', ''],
  ['scorppremium', 'Scorp Premium', 'Scorp Premium: conta oficial.', ''],
  ['scorpads', 'Scorp Ads', 'Anúncios na Scorp: conta oficial para empresas.', ''],
  ['scorpsuporte', 'Scorp Suporte', 'Suporte oficial da Scorp.', ''],
  ['scorpajuda', 'Scorp Ajuda', 'Central de ajuda oficial da Scorp.', ''],
  ['scorpseguranca', 'Scorp Segurança', 'Segurança e privacidade: conta oficial da Scorp.', ''],
  ['scorpdesenvolvedores', 'Scorp Desenvolvedores', 'Conta oficial da Scorp para desenvolvedores.', ''],
  ['scorpdesign', 'Scorp Design', 'Design da Scorp: conta oficial.', ''],
  ['scorpfutebol', 'Scorp Futebol', 'Conta oficial da Scorp sobre futebol.', ''],
  ['scorpanime', 'Scorp Anime', 'Conta oficial da Scorp sobre anime.', ''],
  ['scorpseries', 'Scorp Séries', 'Conta oficial da Scorp sobre séries.', ''],
  ['scorppodcasts', 'Scorp Podcasts', 'Podcasts oficiais da Scorp.', ''],
  ['scorpmoda', 'Scorp Moda', 'Conta oficial da Scorp sobre moda.', ''],
  ['scorpculinaria', 'Scorp Culinária', 'Conta oficial da Scorp sobre culinária.', ''],
  ['scorpviagens', 'Scorp Viagens', 'Conta oficial da Scorp sobre viagens.', ''],
  ['scorpfotografia', 'Scorp Fotografia', 'Conta oficial da Scorp sobre fotografia.', ''],
  ['scorpartes', 'Scorp Artes', 'Conta oficial da Scorp sobre artes.', ''],
  ['scorpcultura', 'Scorp Cultura', 'Conta oficial da Scorp sobre cultura.', ''],
];
const RESERVED_USERNAMES = ['admin', 'suporte', 'oficial', 'muforce',
  'scorp', 'oscix', 'italo', 'empresas',
  ...OFFICIAL_ACCOUNTS.map(([h]) => h)];
const isReservedUsername = (u) =>
  RESERVED_USERNAMES.includes(String(u || '').toLowerCase());
// Troca referencias oldId -> newId em profundidade (posts, follows,
// conversas, salas...), incluindo chaves e chaves "conv:<id>".
// Arrays de ids nao duplicam o newId. Retorna se mudou algo.
function replaceIdDeep(value, oldId, newId, seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return false;
  seen.add(value);
  let changed = false;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (value[i] === oldId) { value[i] = newId; changed = true; }
      else if (replaceIdDeep(value[i], oldId, newId, seen)) changed = true;
    }
    if (changed) {
      let keptNew = false;
      for (let i = value.length - 1; i >= 0; i--) {
        if (value[i] !== newId) continue;
        if (keptNew) value.splice(i, 1); else keptNew = true;
      }
    }
    return changed;
  }
  for (const k of Object.keys(value)) {
    const nk = k === oldId ? newId
      : k.endsWith(':' + oldId) ? k.slice(0, -oldId.length) + newId : k;
    if (nk !== k) {
      if (!(nk in value)) value[nk] = value[k];
      delete value[k]; changed = true;
      if (replaceIdDeep(value[nk], oldId, newId, seen)) changed = true;
    } else if (value[k] === oldId) { value[k] = newId; changed = true; }
    else if (replaceIdDeep(value[k], oldId, newId, seen)) changed = true;
  }
  return changed;
}
function dedupeMembersById(list, idOf, rankOf) {
  if (!Array.isArray(list)) return false;
  const best = new Map(); let changed = false;
  for (const m of list) {
    const id = m && idOf(m); if (!id) continue;
    if (!best.has(id)) best.set(id, m);
    else { changed = true;
      if (rankOf(m) < rankOf(best.get(id))) best.set(id, m); }
  }
  if (!changed) return false;
  const kept = new Set(best.values());
  for (let i = list.length - 1; i >= 0; i--)
    if (list[i] && idOf(list[i]) && !kept.has(list[i])) list.splice(i, 1);
  return true;
}
function applyOfficialAccounts(db) {
  let changed = false;
  db.accounts = db.accounts || [];
  if (!db.state || typeof db.state !== 'object') db.state = emptyState();
  const byHandle = new Map(db.accounts.map(a =>
    [String(a.username || '').toLowerCase(), a]));
  const officials = [];
  for (const [handle, name, bio, location] of OFFICIAL_ACCOUNTS) {
    let a = byHandle.get(handle);
    // Handle ja tomado por conta alheia (sem marca oficial): nao
    // sequestrar nem travar conta de terceiro; fica p/ ajuste manual.
    if (a && !a.officialScorp && a.id !== 'u_official_' + handle) {
      officials.push(null); continue;
    }
    if (!a) {
      a = { id: 'u_official_' + handle, username: handle, email: '',
        createdAt: new Date().toISOString(), publicKeyJwk: null,
        salt: randomHex(16), hash: randomHex(32),
        pwAlgo: 'locked-official' };
      db.accounts.push(a); byHandle.set(handle, a); changed = true;
    }
    const desired = { username: handle, name, bio, location,
      avatar: OFFICIAL_LOGO_URL, banner: OFFICIAL_BANNER_BLACK,
      bannerColor: '#000000', website: 'https://scorp-teste.pages.dev',
      verifiedKind: 'gold', officialScorp: true,
      affiliatedTo: handle === 's' ? null : 's',
      profileSticker: handle === 's' ? { type: 'logo' }
        : { type: 'affiliate', handle: 's' } };
    for (const [k, v] of Object.entries(desired))
      if (JSON.stringify(a[k]) !== JSON.stringify(v)) {
        a[k] = v; changed = true; }
    if (a.pwAlgo !== 'locked-official') {
      a.pwAlgo = 'locked-official';
      a.salt = randomHex(16); a.hash = randomHex(32); changed = true;
    }
    officials.push(a);
  }
  const s = officials[0];
  if (!s) return changed;
  // Apaga @scorp migrando referencias p/ @s (posts/seguidores/canal
  // nao somem). Tombstone guarda o id antigo p/ salas/mensagens de
  // sala (storage separado/lazy) e p/ sync velho nao ressuscitar.
  const old = db.accounts.find(a =>
    String(a.username || '').toLowerCase() === 'scorp');
  if (old && old.id !== s.id) {
    db.deletedOfficialScorpId = old.id;
    db.accounts = db.accounts.filter(a => a.id !== old.id);
    db.sessions = db.sessions || {};
    for (const k of Object.keys(db.sessions)) {
      const v = db.sessions[k];
      if ((typeof v === 'string' ? v : v?.userId) === old.id)
        delete db.sessions[k];
    }
    if (Array.isArray(db.apiKeys))
      db.apiKeys = db.apiKeys.filter(k => k.userId !== old.id);
    changed = true;
  }
  const tomb = db.deletedOfficialScorpId;
  if (tomb && tomb !== s.id) {
    if (Array.isArray(db.state.users)) {
      const before = db.state.users.length;
      db.state.users = db.state.users.filter(u =>
        u && u.id !== tomb &&
        !(String(u.username || '').toLowerCase() === 'scorp' &&
          u.id !== s.id));
      if (db.state.users.length !== before) changed = true;
    }
    if (replaceIdDeep(db.state, tomb, s.id)) changed = true;
    for (const obj of [db.edgeMeta, db.userLists, db.userPrefs,
        db.userSettings, db.adCredits, db.affiliateApprovals])
      if (obj && replaceIdDeep(obj, tomb, s.id)) changed = true;
    const roleRank = (r) => ({ owner: 0, admin: 1, moderator: 2,
      member: 3 })[r] ?? 4;
    for (const c of db.state.communities || [])
      if (dedupeMembersById(c.members, m => m.id || m.userId,
        m => roleRank(m.role))) changed = true;
    for (const sp of db.state.spaces || [])
      if (dedupeMembersById(sp.participants, m => m.userId || m.id,
        m => roleRank(m.role))) changed = true;
  }
  // Seguir: oficiais -> @s/@italo/@empresas; @s -> @italo/@empresas.
  const targets = [s,
    byHandle.get('italo'), byHandle.get('empresas')].filter(Boolean);
  db.state.followEdges = db.state.followEdges || {};
  for (const a of officials) {
    if (!a) continue;
    const want = targets.filter(t => t.id !== a.id).map(t => t.id);
    const cur = Array.isArray(db.state.followEdges[a.id])
      ? db.state.followEdges[a.id] : [];
    const next = [...new Set([...cur.filter(id => id !== a.id), ...want])];
    if (JSON.stringify(next) !== JSON.stringify(cur)) {
      db.state.followEdges[a.id] = next; changed = true; }
  }
  // Consentimento da afiliacao: o @s aprova as oficiais (figurinha
  // affiliate so expoe com aprovacao no modelo existente).
  db.affiliateApprovals = db.affiliateApprovals || {};
  const approved = new Set(db.affiliateApprovals[s.id] || []);
  const beforeApproved = approved.size;
  for (const a of officials) if (a && a.id !== s.id) approved.add(a.id);
  if (approved.size !== beforeApproved ||
      !Array.isArray(db.affiliateApprovals[s.id])) {
    db.affiliateApprovals[s.id] = [...approved]; changed = true; }
  return changed;
}
// Salas (canal Scorp Atualizacoes): dono/membros do @scorp apagado
// passam p/ @s; canal nao e apagado. Idempotente.
function applyOfficialRooms(db, roomsData) {
  const tomb = db && db.deletedOfficialScorpId;
  if (!tomb || !roomsData || !Array.isArray(roomsData.rooms)) return false;
  const s = (db.accounts || []).find(a =>
    String(a.username || '').toLowerCase() === 's');
  if (!s || tomb === s.id) return false;
  let changed = replaceIdDeep(roomsData, tomb, s.id);
  const roleRank = (r) => ({ owner: 0, admin: 1, moderator: 2,
    member: 3 })[r] ?? 4;
  for (const room of roomsData.rooms)
    if (dedupeMembersById(room.members, m => m.id,
      m => roleRank(m.role))) changed = true;
  return changed;
}
// @empresas = empresa verificada (dourado), gravado na conta.
for (const a of db.accounts)
  if (String(a.username||'').toLowerCase()==='empresas') a.verifiedKind='gold';
// v39: oficiais/@s, @scorp apagado migrando referencias (salas em
// ensureRooms, abaixo). Persistencia na subida via saveQuiet apos
// ensureRooms; aqui so o banco em memoria.
const officialAccountsChanged = applyOfficialAccounts(db);
const verifiedOut = (a) => {
  const u=String(a?.username||'').toLowerCase();
  if (a?.verifiedKind==='gold'||a?.officialScorp||['s','empresas','oscix'].includes(u)) return 'gold';
  if (a?.verifiedKind==='white') return 'white';
  return (a?.premiumTier==='premium'&&a.premiumExpiresAt&&Date.parse(a.premiumExpiresAt)>Date.now())?'blue':'none';
};
const profileStickerOut = (a) => {
  const st = a && a.profileSticker;
  if (!st || !['logo', 'star', 'affiliate'].includes(st.type)) return null;
  if (st.type === 'affiliate') {
    if (st.pending) return null;
    const h = String(st.handle || '').replace(/^@/, '').toLowerCase();
    return /^[a-z0-9_.]{1,30}$/.test(h) ? { type: 'affiliate', handle: h } : null;
  }
  return { type: st.type };
};
const pubUser = (a) => ({
  id: a.id, name: a.name, username: a.username, email: a.email, phone: '',
  bio: a.bio || '', avatar: a.avatar || './assets/default_avatar.svg', banner: a.banner || '',
  bannerColor: a.bannerColor || null, official: a.officialScorp === true,
  affiliatedTo: a.affiliatedTo || null, profileSticker: profileStickerOut(a),
  location: a.location || '', website: a.website || '', birthDate: a.birthDate || '', joinedDate: 'dezembro de 2026',
  verified: verifiedOut(a), followersCount: 0, followingCount: 0,
  premiumTier: (a.premiumTier==='premium' && a.premiumExpiresAt && Date.parse(a.premiumExpiresAt)>Date.now()) ? 'premium' : 'none', premiumExpiresAt: a.premiumExpiresAt || null, premiumActivatedAt: a.premiumActivatedAt || null, premiumDurationDays: a.premiumDurationDays || null,
  profileRing: (a.premiumTier === 'premium' && a.premiumExpiresAt && Date.parse(a.premiumExpiresAt) > Date.now()) ? (a.profileRing || null) : null,
  isBot: false, authProvider: 'email', publicKeyJwk: a.publicKeyJwk || null,
});
function syncUserIntoState(a) {
  const u = pubUser(a);
  const i = db.state.users.findIndex(x => x.id === a.id);
  if (i >= 0) { db.state.users[i] = { ...db.state.users[i], ...u };
    delete db.state.users[i].premiumRedeemedToken; }
  else db.state.users.push(u);
}
const SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000;
function newSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions[crypto.createHash('sha256').update(token).digest('hex')] =
    { userId, createdAt: Date.now() };
  return token;
}
function sessionUserId(token) {
  const key = crypto.createHash('sha256').update(String(token).trim()).digest('hex');
  const v = db.sessions[key];
  if (!v) return null;
  if (typeof v === 'string') return v; // sessão antiga persistida
  if (Date.now() - (v.createdAt || 0) > SESSION_TTL_MS) { delete db.sessions[key]; return null; }
  return v.userId;
}
function authUser(req) {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
  if (!m) return null;
  const uid = sessionUserId(m[1]);
  return db.accounts.find(a => a.id === uid) || null;
}
const COLLECTIONS = ['posts','users','spaces','communities','lists','conversations','notifications',
  'creatorSubscriptions','creatorTips','creatorPayouts','drafts','scheduledPosts','bookmarkFolders','trends','supportTickets','lgpdRequests','reports'];
/* Sync com dono: conta logada nao cria/edita como outra pessoa.
   Interacoes legitimas em post alheio (curtir/comentar) passam
   so nos campos de interacao; autor/conteudo sao imutaveis para
   quem nao e o autor. Oscix responde via watcher do cliente:
   excecao estreita, so resposta marcada a post existente. */
function mergeSync(body, me) {
  const s = db.state, myId = me ? me.id : '';
  const oscix = db.accounts.find(a => a.username.toLowerCase() === 'oscix');
  const INTERACT = ['likes','likedBy','likeCount','reposts','repostedBy',
    'repostCount','bookmarks','bookmarkedBy','bookmarkCount','views',
    'viewCount','comments','commentCount','poll','quotedBy'];
  for (const c of COLLECTIONS) {
    if (!Array.isArray(body[c])) continue;
    const map = new Map((s[c] || []).map(x => [x.id, x]));
    for (const item of body[c]) {
      if (!item || !item.id) continue;
      const prev = map.get(item.id);
      const clean = { ...item };
      delete clean.premiumRedeemedToken;
      if (c === 'users') {
        if (item.id !== myId) continue;
        if (!db.accounts.some(a => a.id === item.id)) continue;
        const safe = { ...clean };
        delete safe.verified; delete safe.verifiedKind; delete safe.premiumTier;
        delete safe.premiumExpiresAt; delete safe.isBot;
        delete safe.affiliatedTo; delete safe.official;
        delete safe.officialScorp; delete safe.bannerColor;
        delete safe.profileSticker;
        map.set(item.id, { ...prev, ...safe });
        continue;
      }
      if (c === 'posts') {
        if (!prev) {
          const isOscixReply = oscix && clean.authorId === oscix.id &&
            (clean.oscixReplyTo || clean.agentReplyTo) &&
            (s.posts || []).some(x => x.id === (clean.oscixReplyTo || clean.agentReplyTo));
          if (clean.authorId !== myId && !isOscixReply) continue;
          map.set(item.id, clean);
        } else if (prev.authorId === myId) {
          map.set(item.id, { ...prev, ...clean, authorId: prev.authorId });
        } else {
          const next = { ...prev };
          for (const f of INTERACT) if (f in clean) next[f] = clean[f];
          if (Array.isArray(clean.comments)) {
            const known = new Map((prev.comments || []).map(x => [x.id, x]));
            for (const cm of clean.comments)
              if (cm && cm.id && (known.has(cm.id) || cm.authorId === myId))
                known.set(cm.id, known.get(cm.id) || cm);
            next.comments = [...known.values()];
          }
          map.set(item.id, next);
        }
        continue;
      }
      if (c === 'conversations') {
        const parts = prev ? prev.participantIds : clean.participantIds;
        if (!Array.isArray(parts) || !parts.includes(myId)) continue;
        const known = new Map(((prev && prev.messages) || []).map(m => [m.id, m]));
        const msgs = [];
        for (const m of (clean.messages || [])) {
          if (!m || !m.id) continue;
          if (known.has(m.id)) msgs.push({ ...known.get(m.id), read: m.read, reaction: m.reaction });
          else if ((m.senderId || m.authorId) === myId) msgs.push(m);
        }
        map.set(item.id, { ...prev, ...clean, participantIds: parts,
          messages: msgs.length ? msgs : ((prev && prev.messages) || []) });
        continue;
      }
      if (c === 'notifications') {
        if (!prev) {
          const actor = clean.actorId || clean.senderId || clean.fromUserId;
          if (actor && actor !== myId && clean.recipientId !== myId) continue;
          map.set(item.id, clean);
        } else if (prev.recipientId === myId) {
          map.set(item.id, { ...prev, read: clean.read });
        }
        continue;
      }
      if (c === 'spaces') {
        const host = prev ? prev.hostId : clean.hostId;
        if (!prev && host !== myId) continue;
        if (prev && host !== myId) {
          const next = { ...prev };
          for (const f of ['participants','chatMessages','captions','listeners'])
            if (f in clean) next[f] = clean[f];
          map.set(item.id, next);
        } else map.set(item.id, { ...prev, ...clean, hostId: host });
        continue;
      }
      if (['creatorTips','creatorSubscriptions','creatorPayouts'].includes(c)) {
        if (!prev) {
          const actor = c === 'creatorTips' ? clean.senderId
            : c === 'creatorSubscriptions' ? clean.subscriberId : clean.creatorId;
          if (actor !== myId) continue;
          map.set(item.id, clean);
        } else if (prev.creatorId === myId || prev.senderId === myId ||
                   prev.subscriberId === myId) {
          map.set(item.id, { ...prev, ...clean,
            creatorId: prev.creatorId, senderId: prev.senderId,
            subscriberId: prev.subscriberId });
        }
        continue;
      }
      if (['drafts','scheduledPosts','bookmarkFolders','supportTickets',
           'lgpdRequests','reports'].includes(c)) {
        const owner = prev ? (prev.userId || prev.ownerId)
          : (clean.userId || clean.ownerId);
        if (owner && owner !== myId) continue;
        map.set(item.id, { ...prev, ...clean });
        continue;
      }
      if (['lists','communities'].includes(c)) {
        const owner = prev ? (prev.ownerId || prev.creatorId || prev.userId)
          : (clean.ownerId || clean.creatorId || clean.userId);
        if (!prev && owner && owner !== myId) continue;
        if (prev && owner && owner !== myId) {
          const next = { ...prev };
          for (const f of ['memberIds','members','followers','subscriberIds'])
            if (f in clean) next[f] = clean[f];
          map.set(item.id, next);
        } else map.set(item.id, { ...prev, ...clean });
        continue;
      }
      map.set(item.id, { ...prev, ...clean });
    }
    s[c] = [...map.values()];
  }
  if (body.followEdges && typeof body.followEdges === 'object' &&
      Array.isArray(body.followEdges[myId]))
    s.followEdges = { ...s.followEdges, [myId]: body.followEdges[myId] };
  const ownPost = id => (s.posts || []).some(x => x.id === id && x.authorId === myId);
  const ownSpace = id => (s.spaces || []).some(x => x.id === id && x.hostId === myId);
  const ownList = id => (s.lists || []).some(x =>
    x.id === id && (x.ownerId || x.creatorId || x.userId) === myId);
  const ownMsg = id => (s.conversations || []).some(cv =>
    (cv.messages || []).some(m => m.id === id &&
      (m.senderId || m.authorId) === myId));
  const delGuard = { deletedPostIds: ownPost, deletedSpaceIds: ownSpace,
    deletedListIds: ownList, deletedMessageIds: ownMsg };
  for (const k of ['deletedPostIds', 'deletedSpaceIds', 'deletedListIds', 'deletedMessageIds', 'closeFriendIds', 'closeFriendOfIds', 'mutedUserIds', 'blockedUserIds', 'hiddenPostIds', 'hiddenTrendIds', 'recentSearches'])
    if (Array.isArray(body[k])) {
      const incoming = delGuard[k] ? body[k].filter(delGuard[k]) : body[k];
      s[k] = [...new Set([...(s[k] || []), ...incoming])];
    }
  db.userPrefs = db.userPrefs || {}; db.userSettings = db.userSettings || {};
  if (body.userPreferences && typeof body.userPreferences === 'object')
    db.userPrefs[myId] = { ...(db.userPrefs[myId] || {}), ...body.userPreferences };
  if (body.settings && typeof body.settings === 'object')
    db.userSettings[myId] = { ...(db.userSettings[myId] || {}), ...body.settings };
  if (body.liveStudio && typeof body.liveStudio === 'object')
    s.liveStudio = { ...s.liveStudio, [myId]: body.liveStudio[myId] || body.liveStudio };
  if (body.clearedConversations && typeof body.clearedConversations === 'object') {
    const mineCleared = {};
    for (const [cid, v] of Object.entries(body.clearedConversations)) {
      const cv = (s.conversations || []).find(x => x.id === cid);
      if (cv && (cv.participantIds || []).includes(myId))
        mineCleared[cid + ':' + myId] = v;
    }
    s.clearedConversations = { ...s.clearedConversations, ...mineCleared };
  }
  const del = new Set(s.deletedPostIds || []);
  s.posts = s.posts.filter(p => !del.has(p.id));
  for (const a of db.accounts) syncUserIntoState(a);
}

// Rate-limit básico em memória (por IP; atrás do Render vale o X-Forwarded-For).
const rlBuckets = new Map();
function rateLimited(key, max, windowMs) {
  const now = Date.now();
  const arr = (rlBuckets.get(key) || []).filter(t => now - t < windowMs);
  arr.push(now); rlBuckets.set(key, arr);
  if (rlBuckets.size > 10000) rlBuckets.clear();
  return arr.length > max;
}
function rateCheck(key, max, windowMs) {
  const now = Date.now();
  const arr = (rlBuckets.get(key) || []).filter(t => now - t < windowMs);
  rlBuckets.set(key, arr);
  return arr.length >= max;
}
function rateRecord(key, windowMs) {
  const now = Date.now();
  const arr = (rlBuckets.get(key) || []).filter(t => now - t < windowMs);
  arr.push(now); rlBuckets.set(key, arr);
}
const clientIp = (req) => String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
  || req.socket.remoteAddress || '?';

/* Grupos e canais na DM (v11), paridade com o Worker: fora do
   db.state (nao vazam no /api/state), em db.rooms/db.roomMessages.
   Retencao: ultimas 2.000 mensagens/sala. SSE emite "rooms" sem
   bump do timestamp de estado. */
const ROOM_MSG_CAP = 2000;
const ROOM_REACTIONS = ['❤️', '👍', '🔥', '😂', '😮', '😢'];
const sseClients = new Set();
const saveQuiet = () => { // persiste sem bump de updatedAt
  try { fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify(db)); fs.renameSync(DATA_FILE + '.tmp', DATA_FILE); } catch {}
  clearTimeout(saveTimer); saveTimer = setTimeout(persistNow, 1500);
};
function emitRooms(action, roomId) {
  const payload = `event: rooms\ndata: ${JSON.stringify({ type: 'rooms', action, roomId, updatedAt: new Date().toISOString() })}\n\n`;
  for (const res of [...sseClients]) { try { res.write(payload); } catch { sseClients.delete(res); } }
}
function ensureRooms() {
  if (!db.rooms || !Array.isArray(db.rooms.rooms)) db.rooms = { rooms: [] };
  if (!db.roomMessages || typeof db.roomMessages !== 'object') db.roomMessages = {};
  // v39: canal/salas e mensagens do @scorp apagado passam p/ @s.
  let roomsChanged = applyOfficialRooms(db, db.rooms);
  const tomb = db.deletedOfficialScorpId;
  const sAcc = tomb && db.accounts.find(a =>
    String(a.username || '').toLowerCase() === 's');
  if (sAcc && tomb !== sAcc.id &&
      replaceIdDeep(db.roomMessages, tomb, sAcc.id)) roomsChanged = true;
  if (roomsChanged) saveQuiet();
  return db.rooms;
}
ensureRooms(); // transfere o canal ja na subida
if (officialAccountsChanged) saveQuiet();
const roomRole = (room, userId) => {
  const m = (room.members || []).find(x => x.id === userId);
  return m ? m.role : null;
};
// v15: convite (codigo guardado na sala; so o dono ve no summary),
// cargos owner/admin/moderator/member e mensagem fixada (snapshot).
const roomInviteValid = (room, code) => {
  if (!room.inviteCode || typeof code !== 'string' || !code) return false;
  const a = Buffer.from(code), b = Buffer.from(room.inviteCode);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
const roomPinnedSnapshot = (msg) => {
  const a = db.accounts.find(x => x.id === msg.authorId);
  return { id: msg.id, authorId: msg.authorId,
    authorName: a ? a.name : (msg.authorName || 'Conta removida'),
    text: msg.text || '', hasImage: !!msg.imageUrl };
};
const roomReserved = (name, handle) =>
  String(name || '').toLowerCase().replace(/ø/g, 'o')
    .replace(/[^a-z0-9]/g, '') === 'scorp' ||
  String(handle || '').toLowerCase() === 'scorp';
const roomOfficial = (user) => !!user && (user.officialScorp === true ||
  ['s', 'oscix', 'italo', 'italoe']
    .includes(String(user.username || '').toLowerCase()));
function roomPhotoCheck(v) {
  if (v === undefined || v === null || v === '') return { ok: true, value: null };
  const m = /^\/api\/uploads\/([a-f0-9]{20})$/.exec(String(v));
  const meta = m && db.uploads ? db.uploads[m[1]] : null;
  const size = meta ? Math.floor(String(meta.data || '').length * 3 / 4) : 0;
  if (!meta || !String(meta.type || '').startsWith('image/') || size > 307200)
    return { ok: false };
  return { ok: true, value: String(v) };
}
function roomSummary(room, me, opts = {}) {
  const role = me ? roomRole(room, me.id) : null;
  const ow = db.accounts.find(a => a.id === room.ownerId);
  return { id: room.id, kind: room.kind, name: room.name,
    description: room.description || '', visibility: room.visibility,
    handle: room.handle || null, ownerId: room.ownerId,
    photoUrl: room.photoUrl || null,
    verified: (room.kind === 'channel' &&
      roomReserved(room.name, room.handle) &&
      roomOfficial(ow)) ? 'gold'
      : (room.verifiedBlue === true ||
         String(room.handle || '').toLowerCase() === 'resenha_do_detetive')
        ? 'blue' : null,
    owner: ow ? { id: ow.id, name: ow.name, handle: ow.username,
      avatarUrl: ow.avatar || './assets/default_avatar.svg' } : null,
    memberCount: (room.members || []).length, joined: !!role, role,
    pinnedMessage: room.pinnedMessage || null,
    inviteCode: (me && room.ownerId === me.id) ? (room.inviteCode || null) : null,
    preview: !role && (room.visibility === 'public' || !!opts.inviteValid),
    canJoin: !role && (room.visibility === 'public' || !!opts.inviteValid),
    lastMessage: room.lastMessage || null,
    updatedAt: room.updatedAt, createdAt: room.createdAt };
}
function roomMessageOut(msg, me) {
  const a = db.accounts.find(x => x.id === msg.authorId);
  const reactions = {};
  for (const [emoji, ids] of Object.entries(msg.reactions || {}))
    if (Array.isArray(ids) && ids.length)
      reactions[emoji] = { count: ids.length, mine: !!me && ids.includes(me.id) };
  return { id: msg.id, roomId: msg.roomId, authorId: msg.authorId,
    authorName: a ? a.name : (msg.authorName || 'Conta removida'),
    authorHandle: a ? a.username : (msg.authorHandle || ''),
    authorAvatar: a ? (a.avatar || './assets/default_avatar.svg') : (msg.authorAvatar || './assets/default_avatar.svg'),
    authorVerified: (() => { const h = String(a ? a.username : (msg.authorHandle || '')).toLowerCase();
      const v = a ? verifiedOut(a)
        : (['s','empresas','scorp','oscix'].includes(h) ? 'gold' : 'none');
      return v === 'none' ? null : v; })(),
    replyTo: msg.replyTo || null,
    imageUrl: msg.imageUrl || null,
    imageW: msg.imageW || null, imageH: msg.imageH || null,
    text: msg.text, at: msg.at, seq: msg.seq, reactions };
}
function findRoom(idOrHandle) {
  const key = String(idOrHandle || '');
  return db.rooms.rooms.find(r => r.id === key)
    || db.rooms.rooms.find(r => r.handle && r.handle === key.replace(/^@/, '').toLowerCase())
    || null;
}
const roomMsgsOf = (roomId) => db.roomMessages[roomId] || (db.roomMessages[roomId] = []);
const ALLOWED_ORIGINS = new Set(['https://oneseek2-pixel.github.io',
  'https://scorp-social.vercel.app']);
const corsOrigin = (req) => {
  const o = req.headers.origin || '';
  return (ALLOWED_ORIGINS.has(o) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o)) ? o : '*';
};
const MAX_BODY = 26_000_000; // upload máx. 25 MB + folga

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const send = (code, obj, extra = {}) => {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': corsOrigin(req), 'Vary': 'Origin',
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
      'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Filename,If-None-Match',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
      'Access-Control-Expose-Headers': 'X-State-Updated-At', 'Cache-Control': 'no-store', ...extra });
    res.end(obj === null ? '' : JSON.stringify(obj));
  };
  if (req.method === 'OPTIONS') return send(204, null);
  const chunks = []; let bodyBytes = 0, bodyTooBig = false;
  for await (const c of req) {
    bodyBytes += c.length;
    if (bodyBytes > MAX_BODY) { bodyTooBig = true; chunks.length = 0; }
    else if (!bodyTooBig) chunks.push(c);
  }
  if (bodyTooBig) return send(413, { error: 'Arquivo ou dados maiores que o limite do servidor de teste (25 MB).' });
  const raw = Buffer.concat(chunks);
  let body = {};
  if (raw.length && String(req.headers['content-type'] || '').includes('application/json')) {
    try { body = JSON.parse(raw.toString()); }
    catch { return send(400, { error: 'JSON inválido no corpo da requisição.' }); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) body = {};
  }
  const me = authUser(req);
  const authReply = (a) => { syncUserIntoState(a); const token = newSession(a.id); save();
    return send(200, { authenticated: true, user: pubUser(a), token, sessionToken: token }); };

  try {
    if (path === '/api/health') { const configured = PERSIST !== 'arquivo-local-descartavel';
      return send(200, { ok: true, status: 'test-environment', disposable: !configured, version: 15, persistence: PERSIST, persistenceConfigured: configured, persistent: configured && !persistError, persistError, lastPersistAt, users: db.accounts.length, posts: db.state.posts.length }); }
    if (path === '/api/geo') return send(200, { countryCode: 'BR', language: 'pt-BR' });
    if (path === '/api/auth/providers' || path === '/api/security/status')
      return send(200, { providers: [], oauthProviders: [] });
    if (path === '/api/auth/check-username') {
      const u = (url.searchParams.get('username') || '').replace(/^@/, '').toLowerCase();
      return send(200, { available: !!u && !isReservedUsername(u) &&
        !db.accounts.some(a => a.username.toLowerCase() === u), normalized: u });
    }
    if (path === '/api/auth/register' && req.method === 'POST') {
      if (rateLimited('register:' + clientIp(req), 10, 60 * 60 * 1000))
        return send(429, { error: 'Muitos cadastros seguidos. Espere um pouco e tente de novo.' });
      const username = String(body.username || '').replace(/^@/, '').trim();
      const email = String(body.email || '').trim().toLowerCase();
      if (!username || !email || !body.password) return send(400, { error: 'Preencha nome de usuário, e-mail e senha.' });
      if (!/^[A-Za-z0-9_.-]{3,30}$/.test(username))
        return send(400, { error: 'Usuário: 3 a 30 caracteres, só letras, números, ponto, hífen ou underline.' });
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254)
        return send(400, { error: 'E-mail inválido.' });
      if (String(body.password).length < 6 || String(body.password).length > 200)
        return send(400, { error: 'A senha deve ter pelo menos 6 caracteres.' });
      if (db.accounts.some(a => a.username.toLowerCase() === username.toLowerCase()))
        return send(409, { error: 'Esse @usuário já existe no ambiente de teste.' });
      if (db.accounts.some(a => a.email === email))
        return send(409, { error: 'Esse e-mail já tem conta no ambiente de teste.' });
      if (isReservedUsername(username))
        return send(409, { error: 'Esse @usuário é reservado.' });
      const a = { id: 'u_' + crypto.randomBytes(8).toString('hex'),
        name: String(body.name || username).slice(0, 80), username, email,
        bio: String(body.bio || '').slice(0, 500),
        avatar: typeof body.avatar === 'string' && body.avatar.length <= 3_000_000 ? body.avatar : './assets/default_avatar.svg',
        publicKeyJwk: body.publicKeyJwk || null, ...hashPw(String(body.password)) };
      db.accounts.push(a); return authReply(a);
    }
    if ((path === '/api/auth/login' || path === '/api/auth/social') && req.method === 'POST') {
      const idf = String(body.identifier || body.email || body.username || '').replace(/^@/, '').trim().toLowerCase();
      if (rateLimited('login:' + clientIp(req) + ':' + idf, 20, 10 * 60 * 1000))
        return send(429, { error: 'Muitas tentativas de login. Espere alguns minutos e tente de novo.' });
      const a = db.accounts.find(x => x.email === idf || x.username.toLowerCase() === idf);
      if (!a) crypto.scryptSync(String(body.password || ''), 'scorp-dummy-salt', 64); // tempo parecido c/ senha errada
      if (!a || !checkPw(String(body.password || ''), a))
        return send(401, { error: 'Conta de teste não encontrada ou senha errada. Contas antigas não existem aqui.' });
      return authReply(a);
    }
    if (path === '/api/auth/me') {
      if (!me) return send(200, { authenticated: false, user: null });
      return send(200, { authenticated: true, user: pubUser(me) });
    }
    if (path === '/api/auth/logout' || path === '/api/auth/logout-all') {
      const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
      if (m) delete db.sessions[crypto.createHash('sha256').update(m[1].trim()).digest('hex')];
      if (path.endsWith('logout-all') && me)
        for (const k of Object.keys(db.sessions)) { const v = db.sessions[k]; if ((typeof v === 'string' ? v : v?.userId) === me.id) delete db.sessions[k]; }
      save(); return send(200, { ok: true });
    }
    if (path === '/api/auth/profile' && req.method === 'PATCH') {
      if (!me) return send(401, { error: 'Não autenticado.' });
      const CAPS = { name: 80, bio: 500, avatar: 3_000_000, banner: 3_000_000, location: 120, website: 300, birthDate: 30 };
      for (const k of Object.keys(CAPS)) if (typeof body[k] === 'string' && body[k].length <= CAPS[k]) me[k] = body[k];
      syncUserIntoState(me); save(); return send(200, { ok: true, user: pubUser(me) });
    }
    if (path === '/api/auth/username' && req.method === 'PATCH') {
      if (!me) return send(401, { error: 'Não autenticado.' });
      const u = String(body.username || '').replace(/^@/, '').trim();
      if (!/^[A-Za-z0-9_.-]{3,30}$/.test(u)) return send(400, { error: 'Usuário: 3 a 30 caracteres, só letras, números, ponto, hífen ou underline.' });
      if (u.toLowerCase() !== me.username.toLowerCase() && isReservedUsername(u))
        return send(409, { error: 'Esse @usuário é reservado.' });
      if (db.accounts.some(a => a.id !== me.id && a.username.toLowerCase() === u.toLowerCase()))
        return send(409, { error: 'Usuário indisponível.' });
      me.username = u; syncUserIntoState(me); save(); return send(200, { ok: true });
    }
    if (path === '/api/auth/change-password' && req.method === 'POST') {
      if (!me || !checkPw(String(body.currentPassword || ''), me)) return send(401, { error: 'Senha atual errada.' });
      if (String(body.newPassword || '').length < 6 || String(body.newPassword).length > 200)
        return send(400, { error: 'A nova senha deve ter pelo menos 6 caracteres.' });
      Object.assign(me, hashPw(String(body.newPassword))); save(); return send(200, { ok: true });
    }
    if (path === '/api/users/directory')
      return send(200, { users: db.accounts.map(pubUser) });
    const byHandle = /^\/api\/users\/by-handle\/(.+)$/.exec(path);
    if (byHandle) {
      const a = db.accounts.find(x => x.username.toLowerCase() === decodeURIComponent(byHandle[1]).replace(/^@/, '').toLowerCase());
      return a ? send(200, { user: pubUser(a) }) : send(404, { error: 'Não encontrado.' });
    }
    if (path === '/api/state' && req.method === 'GET') {
      const since = url.searchParams.get('since');
      if (since && since === db.updatedAt) return send(304, null, { 'X-State-Updated-At': db.updatedAt });
      for (const a of db.accounts) syncUserIntoState(a);
      return send(200, { ...db.state, currentUserId: me ? me.id : '' }, { 'X-State-Updated-At': db.updatedAt });
    }
    if (path === '/api/state' && req.method === 'PUT') {
      if (!me) return send(401, { error: 'Faça login para sincronizar.' });
      mergeSync(body, me); save();
      return send(200, { ok: true, state: db.state }, { 'X-State-Updated-At': db.updatedAt });
    }
    if (path === '/api/state' && req.method === 'DELETE') {
      // Antes qualquer conta logada apagava o estado de TODO mundo.
      return send(403, { error: 'Apagar o estado compartilhado não é permitido no servidor de teste.' });
    }
    if (path === '/api/sync' && req.method === 'POST') {
      if (!me) return send(401, { error: 'Faça login para sincronizar.' });
      mergeSync(body, me); save();
      return send(200, { ok: true, state: { ...db.state, currentUserId: me ? me.id : '' } },
        { 'X-State-Updated-At': db.updatedAt });
    }
    if (path === '/api/posts' && req.method === 'POST') {
      if (!me) return send(401, { error: 'Faça login para postar no teste.' });
      mergeSync({ posts: Array.isArray(body.posts) ? body.posts : [] }, me); save();
      return send(200, { ok: true, posts: db.state.posts }, { 'X-State-Updated-At': db.updatedAt });
    }
    const postId = /^\/api\/posts\/(.+)$/.exec(path);
    if (postId && req.method === 'GET') {
      const p = db.state.posts.find(x => x.id === decodeURIComponent(postId[1]));
      return p ? send(200, { post: p }) : send(404, { error: 'Post não encontrado.' });
    }
    if (path === '/api/close-friends') {
      if (!me) return send(401, { error: 'Não autenticado.' });
      if (req.method === 'PUT') { db.state.closeFriendIds = body.friendIds || []; save(); }
      return send(200, { friendIds: db.state.closeFriendIds || [] });
    }
    if (path === '/api/tips' && req.method === 'POST') {
      // S9 — gorjeta para criador (ambiente de teste, sem dinheiro real).
      if (!me) return send(401, { error: 'Faça login para enviar gorjeta.' });
      const creator = db.accounts.find(a => a.id === body.creatorId);
      if (!creator) return send(404, { error: 'Criador não encontrado.' });
      if (creator.id === me.id) return send(400, { error: 'Você não pode enviar gorjeta para si mesmo.' });
      const amount = Math.round(Number(body.amountBrl) * 100) / 100;
      if (!Number.isFinite(amount) || amount < 1 || amount > 5000)
        return send(400, { error: 'Informe um valor entre R$ 1,00 e R$ 5.000,00.' });
      const tip = {
        id: 'tip_' + crypto.randomBytes(8).toString('hex'),
        creatorId: creator.id, senderId: me.id, amountBrl: amount,
        note: String(body.note || '').trim().slice(0, 140) || undefined,
        receiptCode: 'S9-' + Date.now().toString(36).toUpperCase().slice(-4) +
          crypto.randomBytes(2).toString('hex').toUpperCase(),
        status: 'recorded', createdAt: new Date().toISOString(),
      };
      db.state.creatorTips = [tip, ...(db.state.creatorTips || [])];
      save();
      return send(200, { ok: true, tip });
    }
    if (path === '/api/tips' && req.method === 'GET') {
      if (!me) return send(401, { error: 'Não autenticado.' });
      const tips = (db.state.creatorTips || [])
        .filter(t => t.creatorId === me.id || t.senderId === me.id);
      const sum = arr => arr.reduce((a, t) => a + Number(t.amountBrl || 0), 0);
      return send(200, { tips,
        receivedBrl: sum(tips.filter(t => t.creatorId === me.id)),
        sentBrl: sum(tips.filter(t => t.senderId === me.id)) });
    }
    if (path === '/api/profile/ring' && req.method === 'POST') {
      if (!me) return send(401, { error: 'Não autenticado.' });
      const RINGS = ['none','blue','red','purple','orange','green','gold','gradient'];
      const ring = String(body.ring || '');
      if (!RINGS.includes(ring))
        return send(400, { error: 'Arco inválido.' });
      const prem = me.premiumTier === 'premium' && me.premiumExpiresAt &&
        Date.parse(me.premiumExpiresAt) > Date.now();
      if (!prem)
        return send(403, { error: 'O arco do perfil é só para Premium.' });
      me.profileRing = ring === 'none' ? null : ring;
      syncUserIntoState(me); save();
      return send(200, { ok: true, profileRing: me.profileRing });
    }
    if (path === '/api/premium/waitlist') return send(200, { position: body.join ? 1 : null });
    if (path === '/api/premium/redeem' && req.method === 'POST') {
      if (!me) return send(401, { error: 'Faça login para resgatar o código.', codeStatus: 'invalid' });
      if (rateLimited('premium:' + clientIp(req), 10, 10 * 60 * 1000))
        return send(429, { error: 'Muitas tentativas de código. Espere alguns minutos.' });
      const code = String(body.code || '').trim().toUpperCase().replace(/\s+/g, '');
      const CODE_HASHES = ['2f5186e6288dc201c1364a776d13e1e3145ccb0e1694ebcf12c9d6d42ae59ec5', '91d36affd2d4f0a5f37bae1960511027279a7c576308e4c521706aa68a708397', 'aed11cd169ec06e3fa67cb60927c813519508c348cd5140b87b673bd8b7c3be4', 'c9f46fef4c546f4b1107843c4cc46aea05931aff11d1681fcf001a76b73c7606', 'aef3286449fec31fdbe55eac2e25b4feedfbd11a77604f037f979a8fc251733c', '92295e1fdf78675fc72a792f926fbb7703b7fd6e920aa212a1be87dc88dbbceb', '78b46c73ffd76143b90044e285b6e4d7ba3d6a40178823b7368c31b15172ed19', '0ef07b8589a2353b84d493129368a10ccb99ad1ee37ef48bcd538e6cabb040dd', '83ee812f363a2da5be75cbf7e49bdc5395b1e6bee8f751f9a8670af317578cd8', 'd4717d6867bf4054d82eee1295b1e303b8ffc9333548efa025d30d8c3e651959', 'ca1d71c8a9f1b2f37ceb9c6a9351956209ada04a168c7c00bca80c3fe9c910a5'];
      const h = crypto.createHash('sha256').update(code).digest('hex');
      if (!CODE_HASHES.includes(h)) return send(400, { error: 'Código inválido. Verifique e tente novamente.', codeStatus: 'invalid' });
      db.premiumUsedCodes = db.premiumUsedCodes || {};
      for (const k of Object.keys(db.premiumUsedCodes)) {
        if (k.startsWith('hash:')) continue;
        const legacy = 'hash:' + crypto.createHash('sha256')
          .update(k.trim().toUpperCase().replace(/\s+/g, '')).digest('hex');
        if (!db.premiumUsedCodes[legacy])
          db.premiumUsedCodes[legacy] = db.premiumUsedCodes[k];
        delete db.premiumUsedCodes[k];
      }
      const codeKey = 'hash:' + h;
      const usedBy = db.premiumUsedCodes[codeKey];
      if (usedBy && usedBy !== me.id) return send(409, { error: 'Este código já foi utilizado e não está mais disponível.', codeStatus: 'already_used' });
      if (!usedBy) {
        const now = Date.now();
        const base = Math.max(now, Date.parse(me.premiumExpiresAt || '') || 0);
        me.premiumTier = 'premium'; me.premiumActivatedAt = new Date(now).toISOString();
        me.premiumExpiresAt = new Date(base + 30*24*60*60*1000).toISOString(); me.premiumDurationDays = 30;
        db.premiumUsedCodes[codeKey] = me.id;
      }
      syncUserIntoState(me); save();
      return send(200, { ok: true, codeStatus: usedBy ? 'already_redeemed' : 'redeemed', durationDays: 30, expiresAt: me.premiumExpiresAt, user: pubUser(me) });
    }
    if (path === '/api/upload' && req.method === 'POST') {
      if (!me) return send(401, { error: 'Não autenticado.' });
      if (rateLimited('upload:' + me.id, 60, 60 * 60 * 1000))
        return send(429, { error: 'Muitos uploads seguidos. Espere um pouco.' });
      if (raw.length > 25_000_000) return send(413, { error: 'Arquivo maior que 25 MB (limite do servidor de teste).' });
      const id = crypto.randomBytes(10).toString('hex');
      db.uploads[id] = { type: req.headers['content-type'] || 'application/octet-stream', data: raw.toString('base64') };
      save(); return send(200, { url: `/api/uploads/${id}` });
    }
    if (path === '/api/upload/chunk/init' && req.method === 'POST') {
      if (!me) return send(401, { error: 'Não autenticado.' });
      if (Number(body.totalSize || 0) > 25_000_000) return send(413, { error: 'Arquivo maior que 25 MB (limite do servidor de teste).' });
      const cid = crypto.randomBytes(10).toString('hex');
      globalThis.__chunks = globalThis.__chunks || {};
      globalThis.__chunks[cid] = { parts: [], bytes: 0, ownerId: me.id, createdAt: Date.now(), mime: String(body.mimeType || ''), name: String(body.filename || '') };
      return send(200, { uploadId: cid, chunkSize: 2 * 1024 * 1024 });
    }
    const chM = /^\/api\/upload\/chunk\/([^/]+)\/(\d+)$/.exec(path);
    if (chM && req.method === 'POST' && globalThis.__chunks && globalThis.__chunks[chM[1]]) {
      const up = globalThis.__chunks[chM[1]];
      if (!me || up.ownerId !== me.id) return send(401, { error: 'Não autenticado.' });
      if (Date.now() - up.createdAt > 30 * 60 * 1000) { delete globalThis.__chunks[chM[1]]; return send(410, { error: 'Upload expirado. Tente de novo.' }); }
      const idx = Number(chM[2]);
      if (idx > 100) return send(400, { error: 'Parte de upload inválida.' });
      up.bytes += raw.length - (up.parts[idx]?.length || 0);
      if (up.bytes > 25_000_000) { delete globalThis.__chunks[chM[1]]; return send(413, { error: 'Arquivo maior que 25 MB (limite do servidor de teste).' }); }
      up.parts[idx] = raw;
      return send(200, { ok: true });
    }
    const ccM = /^\/api\/upload\/chunk\/([^/]+)\/complete$/.exec(path);
    if (ccM && req.method === 'POST' && globalThis.__chunks && globalThis.__chunks[ccM[1]]) {
      if (!me || globalThis.__chunks[ccM[1]].ownerId !== me.id) return send(401, { error: 'Não autenticado.' });
      const upc = globalThis.__chunks[ccM[1]]; delete globalThis.__chunks[ccM[1]];
      const buf = Buffer.concat(upc.parts.filter(Boolean));
      if (buf.length > 25_000_000) return send(413, { error: 'Arquivo maior que 25 MB (limite do servidor de teste).' });
      const id = crypto.randomBytes(10).toString('hex');
      db.uploads[id] = { type: upc.mime || 'application/octet-stream', data: buf.toString('base64') };
      save();
      const kind = upc.mime.startsWith('video/') ? 'video' : upc.mime.startsWith('image/') ? 'image' : 'file';
      return send(200, { url: `/api/uploads/${id}`, kind, mimeType: upc.mime, size: buf.length });
    }
    const up = /^\/api\/uploads\/(.+)$/.exec(path);
    if (up && db.uploads[up[1]] && db.uploads[up[1]].roomId) {
      // Imagem de grupo/canal (v15): membro le; previa de sala
      // publica (logado) le; privada so com ?invite=CODIGO valido
      // ou sendo membro. Sem acesso: 404.
      ensureRooms();
      const room = findRoom(db.uploads[up[1]].roomId);
      const inviteOk = room &&
        roomInviteValid(room, url.searchParams.get('invite') || '');
      if (!me || !room || !(roomRole(room, me.id) ||
          room.visibility === 'public' || inviteOk))
        return send(404, { error: 'Arquivo não encontrado.' });
    }
    if (up && db.uploads[up[1]]) {
      // Range de verdade: player do app (ExoPlayer/AVPlayer) pede pedaços do
      // vídeo; sem 206 ele baixa o arquivo inteiro antes de tocar.
      const f = db.uploads[up[1]];
      const buf = Buffer.from(f.data, 'base64');
      const base = { 'Content-Type': f.type, 'Accept-Ranges': 'bytes',
        'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': 'sandbox',
        'Access-Control-Allow-Origin': corsOrigin(req),
        'Access-Control-Expose-Headers': 'Content-Range,Accept-Ranges,Content-Length' };
      const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
      if (m) {
        let start = m[1] === '' ? Math.max(0, buf.length - Number(m[2] || 0)) : Number(m[1]);
        let end = m[1] === '' || m[2] === '' ? buf.length - 1 : Math.min(Number(m[2]), buf.length - 1);
        if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= buf.length) {
          res.writeHead(416, { ...base, 'Content-Range': `bytes */${buf.length}` });
          return res.end();
        }
        res.writeHead(206, { ...base, 'Content-Range': `bytes ${start}-${end}/${buf.length}`,
          'Content-Length': end - start + 1 });
        return res.end(req.method === 'HEAD' ? undefined : buf.subarray(start, end + 1));
      }
      res.writeHead(200, { ...base, 'Content-Length': buf.length });
      return res.end(req.method === 'HEAD' ? undefined : buf);
    }
    if (path === '/api/events') { // SSE: heartbeat + evento rooms
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
      res.write(`data: ${JSON.stringify({ type: 'hello', test: true })}\n\n`);
      sseClients.add(res);
      const t = setInterval(() => res.write(': ping\n\n'), 25000);
      req.on('close', () => { clearInterval(t); sseClients.delete(res); }); return;
    }
    // ---- Frente 1: endpoints internos que o bundle original chama e
    // faltavam no teste (denunciar/suporte/LGPD/chaves/Space/troca de conta).
    // Sem eles, modais e páginas existiam mas falhavam ao enviar.
    db.reports = db.reports || []; db.appeals = db.appeals || [];
    db.tickets = db.tickets || []; db.lgpdRequests = db.lgpdRequests || [];
    db.apiKeys = db.apiKeys || []; db.userMeta = db.userMeta || {};
    const proto = (p) => p + '-' + Date.now().toString(36).toUpperCase() + '-' +
      crypto.randomBytes(2).toString('hex').toUpperCase();
    const meta = () => (db.userMeta[me.id] = db.userMeta[me.id] || {});
    if (path === '/api/auth/switch-session' && req.method === 'POST') {
      const tok = String(body.sessionToken || '');
      const uid = sessionUserId(tok);
      const a = db.accounts.find(x => x.id === uid);
      return a ? send(200, { ok: true, authenticated: true, user: pubUser(a) })
               : send(401, { error: 'Sessão expirada.' });
    }
    if (path === '/api/trust/status')
      return send(200, { ok: true, test: true, operational: true,
        reports: db.reports.length, tickets: db.tickets.length });
    if (path === '/api/trust/transparency') {
      const by = (arr, st) => arr.filter(x => x.status === st).length;
      return send(200, { periodLabel: 'Ambiente de teste — números reais deste servidor',
        reports: { total: db.reports.length, resolved: by(db.reports, 'resolved'),
          dismissed: by(db.reports, 'dismissed'), coordinatedAlertsProtected: 0 },
        strikes: { total: 0 },
        appeals: { total: db.appeals.length, granted: by(db.appeals, 'granted'),
          independentReviews: db.appeals.length },
        lgpd: { total: db.lgpdRequests.length, completed: by(db.lgpdRequests, 'completed') },
        incidents: { anpdReported: 0 } });
    }
    if (path === '/api/trust/me') {
      if (!me) return send(200, { ok: true, standing: null, staff: null,
        myTickets: [], myReports: [], myAppeals: [], safetyControls: null, supportTier: null });
      return send(200, { ok: true,
        standing: { accountStatus: 'good', reason: '', justification: '',
          expiresAt: null, featureLocks: {}, strikes: [] },
        staff: null, supportTier: { id: 'test', label: 'Teste', estimatedResponse: 'Até 72h úteis' },
        myTickets: db.tickets.filter(t => t.userId === me.id),
        myReports: db.reports.filter(r => r.reporterId === me.id),
        myAppeals: db.appeals.filter(a => a.userId === me.id),
        safetyControls: meta().safetyControls || null });
    }
    if (path === '/api/trust/reports' && req.method === 'POST') {
      if (!me) return send(401, { error: 'Entre na sua conta para denunciar.' });
      if (!String(body.targetLabel || body.targetId || '').trim())
        return send(400, { error: 'Informe o @, link ou identificador do conteúdo denunciado.' });
      const report = { id: 'rep_' + crypto.randomBytes(8).toString('hex'),
        protocol: proto('TS'), reporterId: me.id,
        targetType: String(body.targetType || 'post'), targetId: String(body.targetId || ''),
        targetLabel: String(body.targetLabel || ''), reportedUserId: body.reportedUserId || '',
        reportedHandle: body.reportedHandle || '', reason: String(body.reason || ''),
        details: String(body.details || '').slice(0, 2000),
        evidence: String(body.evidence || '').slice(0, 500),
        status: 'open', createdAt: new Date().toISOString(),
        autoTriageNotes: ['Triagem anti-abuso registrada no ambiente de teste.',
          'Revisão contextual pendente — nenhuma conta é derrubada automaticamente.'] };
      db.reports.unshift(report); save();
      return send(200, { ok: true, report });
    }
    if (path === '/api/trust/appeals' && req.method === 'POST') {
      if (!me) return send(401, { error: 'Entre na sua conta para enviar um recurso.' });
      if (String(body.justification || '').trim().length < 15)
        return send(400, { error: 'Explique sua contestação com pelo menos 15 caracteres.' });
      const appeal = { id: 'apl_' + crypto.randomBytes(8).toString('hex'),
        protocol: proto('RC'), userId: me.id,
        contestType: String(body.contestType || 'strike'),
        targetRecordId: String(body.targetRecordId || ''),
        justification: String(body.justification).slice(0, 2000),
        independentReview: true, status: 'open', createdAt: new Date().toISOString() };
      db.appeals.unshift(appeal); save();
      return send(200, { ok: true, appeal });
    }
    if (path === '/api/trust/safety-controls' && req.method === 'PUT') {
      if (!me) return send(401, { error: 'Não autenticado.' });
      meta().safetyControls = { ...(meta().safetyControls || {}), ...body };
      save(); return send(200, { ok: true, safetyControls: meta().safetyControls });
    }
    if (path === '/api/support/tickets' && req.method === 'POST') {
      if (!me) return send(401, { error: 'Entre na sua conta para abrir um chamado.' });
      if (!String(body.subject || '').trim() || !String(body.message || '').trim())
        return send(400, { error: 'Preencha assunto e descrição detalhada.' });
      const now = new Date().toISOString();
      const ticket = { id: 'tkt_' + crypto.randomBytes(8).toString('hex'),
        protocol: proto('SUP'), userId: me.id,
        channel: String(body.channel || 'help'), category: String(body.category || ''),
        subject: String(body.subject).slice(0, 160), status: 'open',
        tier: { estimatedResponse: 'Até 72h úteis' },
        messages: [{ id: 'msg_' + crypto.randomBytes(6).toString('hex'),
          senderName: me.name, isOfficialStaff: false,
          text: String(body.message).slice(0, 4000), createdAt: now }],
        createdAt: now, updatedAt: now };
      db.tickets.unshift(ticket); save();
      return send(200, { ok: true, ticket });
    }
    const tktMsg = /^\/api\/support\/tickets\/([^/]+)\/messages$/.exec(path);
    if (tktMsg && req.method === 'POST') {
      if (!me) return send(401, { error: 'Não autenticado.' });
      const t = db.tickets.find(x => x.id === decodeURIComponent(tktMsg[1]) && x.userId === me.id);
      if (!t) return send(404, { error: 'Chamado não encontrado.' });
      if (!String(body.text || '').trim()) return send(400, { error: 'Escreva uma mensagem.' });
      t.messages.push({ id: 'msg_' + crypto.randomBytes(6).toString('hex'),
        senderName: me.name, isOfficialStaff: false,
        text: String(body.text).slice(0, 4000), createdAt: new Date().toISOString() });
      t.updatedAt = new Date().toISOString(); save();
      return send(200, { ok: true, ticket: t });
    }
    if (path === '/api/lgpd/summary') {
      if (!me) return send(401, { error: 'Não autenticado.' });
      return send(200, { ok: true,
        consents: { analyticsCookies: false, personalizedRecommendations: true,
          regionalLocationFeed: false, ...(meta().consents || {}) },
        requests: db.lgpdRequests.filter(r => r.userId === me.id) });
    }
    if (path === '/api/lgpd/consents' && req.method === 'PUT') {
      if (!me) return send(401, { error: 'Não autenticado.' });
      meta().consents = { ...(meta().consents || {}), ...body }; save();
      return send(200, { ok: true, consents: meta().consents });
    }
    if (path === '/api/lgpd/requests' && req.method === 'POST') {
      if (!me) return send(401, { error: 'Não autenticado.' });
      if (!body.identityConfirmed)
        return send(400, { error: 'Marque a confirmação de titularidade da conta.' });
      const now = Date.now();
      const request = { id: 'lgpd_' + crypto.randomBytes(8).toString('hex'),
        protocol: proto('LGPD'), userId: me.id,
        rightType: String(body.rightType || 'access'),
        details: String(body.details || '').slice(0, 2000), status: 'open',
        responseNote: '', createdAt: new Date(now).toISOString(),
        legalDeadlineAt: new Date(now + 15 * 24 * 60 * 60 * 1000).toISOString() };
      db.lgpdRequests.unshift(request); save();
      return send(200, { ok: true, request });
    }
    if (path === '/api/lgpd/export' && req.method === 'GET') {
      if (!me) return send(401, { error: 'Não autenticado.' });
      const data = { exportedAt: new Date().toISOString(), test: true,
        account: pubUser(me),
        posts: db.state.posts.filter(p => p.authorId === me.id || p.userId === me.id),
        reports: db.reports.filter(r => r.reporterId === me.id),
        tickets: db.tickets.filter(t => t.userId === me.id),
        lgpdRequests: db.lgpdRequests.filter(r => r.userId === me.id),
        consents: meta().consents || {} };
      res.writeHead(200, { 'Content-Type': 'application/json',
        'Content-Disposition': 'attachment; filename="scorp-dados.json"',
        'Access-Control-Allow-Origin': req.headers.origin || '*',
        'Access-Control-Allow-Credentials': 'true' });
      return res.end(JSON.stringify(data, null, 2));
    }
    if (path === '/api/v1/keys' && req.method === 'GET') {
      if (!me) return send(401, { error: 'Não autenticado.' });
      return send(200, { keys: db.apiKeys.filter(k => k.userId === me.id)
        .map(({ hash, ...k }) => k) });
    }
    if (path === '/api/v1/keys' && req.method === 'POST') {
      if (!me) return send(401, { error: 'Não autenticado.' });
      const token = 'scorp_' + crypto.randomBytes(24).toString('hex');
      const key = { id: 'key_' + crypto.randomBytes(8).toString('hex'), userId: me.id,
        name: String(body.name || 'Cliente Terceiro SCORP').slice(0, 80),
        scopes: Array.isArray(body.scopes) ? body.scopes : ['read'],
        prefix: token.slice(0, 12), createdAt: new Date().toISOString(),
        hash: crypto.createHash('sha256').update(token).digest('hex') };
      db.apiKeys.push(key); save();
      const { hash, ...pub } = key;
      return send(200, { ok: true, token, key: pub });
    }
    const keyDel = /^\/api\/v1\/keys\/([^/]+)$/.exec(path);
    if (keyDel && req.method === 'DELETE') {
      if (!me) return send(401, { error: 'Não autenticado.' });
      db.apiKeys = db.apiKeys.filter(k => !(k.id === decodeURIComponent(keyDel[1]) && k.userId === me.id));
      save(); return send(200, { ok: true });
    }
    if (path === '/api/v1/timeline' && req.method === 'GET') {
      const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
      const keyOk = bearer && db.apiKeys.some(k =>
        k.hash === crypto.createHash('sha256').update(bearer[1].trim()).digest('hex'));
      if (!me && !keyOk) return send(401, { error: 'Chave de API inválida ou ausente.' });
      const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit') || 5)));
      return send(200, { ok: true, mode: url.searchParams.get('mode') || 'chronological',
        posts: db.state.posts.slice(0, limit) });
    }
    const spChat = /^\/api\/spaces\/([^/]+)\/chat$/.exec(path);
    if (spChat && req.method === 'POST') {
      if (!me) return send(401, { error: 'Não autenticado.' });
      const sp = db.state.spaces.find(x => x.id === decodeURIComponent(spChat[1]));
      if (!sp) return send(404, { error: 'Space não encontrado.' });
      sp.chatMessages = sp.chatMessages || [];
      if (!sp.chatMessages.some(m => m.id === body.id)) sp.chatMessages.push(body);
      save(); return send(200, { ok: true });
    }
    const spLive = /^\/api\/spaces\/([^/]+)\/live$/.exec(path);
    if (spLive && req.method === 'GET') {
      const sp = db.state.spaces.find(x => x.id === decodeURIComponent(spLive[1]));
      if (!sp) return send(404, { error: 'Space não encontrado.' });
      const ids = new Set([sp.hostId, ...(sp.speakerIds || []), ...(sp.listenerIds || [])]);
      return send(200, { space: sp, updatedAt: db.updatedAt,
        referencedPosts: [], participantUsers: db.state.users.filter(u => ids.has(u.id)) },
        { 'X-State-Updated-At': db.updatedAt });
    }
    const spAudio = /^\/api\/spaces\/([^/]+)\/audio$/.exec(path);
    if (spAudio) {
      // Áudio do Space: chunks efêmeros em memória (não persistem no banco).
      globalThis.__spaceAudio = globalThis.__spaceAudio || {};
      const room = globalThis.__spaceAudio[spAudio[1]] =
        globalThis.__spaceAudio[spAudio[1]] || { seq: 0, chunks: [] };
      if (req.method === 'POST') {
        if (!me) return send(401, { error: 'Não autenticado.' });
        if (String(body.data || '').length > 400000)
          return send(413, { error: 'Chunk de áudio grande demais.' });
        room.chunks.push({ seq: ++room.seq, userId: me.id,
          mimeType: String(body.mimeType || 'audio/webm'), data: String(body.data || ''),
          durationMs: Number(body.durationMs || 0), createdMs: Date.now() });
        room.chunks = room.chunks.filter(c => Date.now() - c.createdMs < 30000).slice(-60);
        return send(200, { ok: true, seq: room.seq });
      }
      const after = Number(url.searchParams.get('after') || 0);
      const exclude = url.searchParams.get('excludeUserId') || '';
      return send(200, { latestSeq: room.seq,
        chunks: room.chunks.filter(c => c.seq > after && c.userId !== exclude) });
    }
    /* ---- Grupos e canais na DM (v11) ----
       v15: privado sem convite = 404 puro p/ nao-membro; com convite
         valido = previa (chat + Entrar). Publico nao-membro = previa.
         Postar/reagir/ler paginado exige entrar (canal: dono/admin
         publicam, moderador so modera). Dono nao sai: apaga. */
    if (path === '/api/rooms' || path.startsWith('/api/rooms/')) {
      if (!me) return send(401, { error: 'Faça login para usar grupos e canais.' });
      ensureRooms();
      const rooms = db.rooms.rooms;
      const notFound = () => send(404, { error: 'Grupo ou canal não encontrado.' });
      if (path === '/api/rooms' && req.method === 'POST') {
        if (rateLimited('room-create:' + me.id, 20, 60 * 60 * 1000))
          return send(429, { error: 'Muitos grupos/canais criados seguidos. Espere um pouco.' });
        const kind = String(body.kind || '');
        if (kind !== 'group' && kind !== 'channel')
          return send(400, { error: 'Tipo inválido: use group ou channel.' });
        const name = String(body.name || '').trim();
        if (!name || name.length > 80)
          return send(400, { error: 'Nome: de 1 a 80 caracteres.' });
        const description = String(body.description || '').trim();
        if (description.length > 280)
          return send(400, { error: 'Descrição: até 280 caracteres.' });
        const visibility = body.visibility === undefined ? 'public' : String(body.visibility);
        if (visibility !== 'public' && visibility !== 'private')
          return send(400, { error: 'Visibilidade inválida: use public ou private.' });
        let handle = null;
        if (body.handle !== undefined && body.handle !== null && String(body.handle).trim() !== '') {
          handle = String(body.handle).trim().replace(/^@/, '').toLowerCase();
          if (!/^[a-z0-9_]{3,32}$/.test(handle))
            return send(400, { error: 'Handle: 3 a 32 caracteres, só letras minúsculas, números ou underline.' });
          if (rooms.some(r => r.handle === handle))
            return send(409, { error: 'Esse handle já está em uso por outro grupo ou canal.' });
        }
        if (roomReserved(name, handle) && !roomOfficial(me))
          return send(403, { error: 'Nome reservado: Scorp é o canal oficial e só as contas oficiais podem usar esse nome.' });
        const photo = roomPhotoCheck(body.photoUrl);
        if (!photo.ok)
          return send(400, { error: 'Foto inválida: envie uma imagem de até 300 KB pelo upload.' });
        const now = new Date().toISOString();
        const room = { id: 'room_' + crypto.randomBytes(8).toString('hex'), kind, name, description,
          visibility, handle, ownerId: me.id, photoUrl: photo.value,
          members: [{ id: me.id, role: 'owner', joinedAt: now }],
          pinnedMessage: null, inviteCode: null,
          lastMessage: null, nextSeq: 1, lastAtMs: 0,
          createdAt: now, updatedAt: now };
        rooms.push(room);
        saveQuiet();
        emitRooms('created', room.id);
        return send(201, { room: roomSummary(room, me) });
      }
      if (path === '/api/rooms' && req.method === 'GET') {
        const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
        const kind = String(url.searchParams.get('kind') || '');
        if (kind && kind !== 'group' && kind !== 'channel')
          return send(400, { error: 'Tipo inválido: use group ou channel.' });
        const visible = rooms.filter(r =>
          (r.visibility === 'public' || roomRole(r, me.id)) &&
          (!kind || r.kind === kind) &&
          (!q || r.name.toLowerCase().includes(q) ||
            (r.handle || '').includes(q.replace(/^@/, '')) ||
            (r.description || '').toLowerCase().includes(q)));
        visible.sort((a, b) => {
          const ma = roomRole(a, me.id) ? 0 : 1;
          const mb = roomRole(b, me.id) ? 0 : 1;
          if (ma !== mb) return ma - mb;
          return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
        });
        return send(200, { rooms: visible.slice(0, 200).map(r => roomSummary(r, me)) });
      }
      const roomM = /^\/api\/rooms\/([^/]+)(?:\/(join|leave|messages|pin|invite|members)(?:\/([^/]+)(?:\/(react|role))?)?)?$/.exec(path);
      if (!roomM) return notFound();
      const room = findRoom(decodeURIComponent(roomM[1]));
      if (!room) return notFound();
      const role = roomRole(room, me.id);
      const isMember = !!role;
      const sub = roomM[2], mid = roomM[3] ? decodeURIComponent(roomM[3]) : null;
      const suppliedInvite = url.searchParams.get('invite') ||
        (typeof body.invite === 'string' ? body.invite : '');
      const inviteValid = roomInviteValid(room, suppliedInvite);
      // Privado de terceiro: 404 puro, exceto previa com convite
      // valido e join (sem codigo 404, errado/revogado 403).
      if (room.visibility === 'private' && !isMember) {
        const isPreviewGet = !sub && req.method === 'GET' && inviteValid;
        const isJoin = sub === 'join' && req.method === 'POST';
        if (!isPreviewGet && !isJoin) return notFound();
        if (isJoin && !suppliedInvite) return notFound();
        if (isJoin && !inviteValid)
          return send(403, { error: 'Convite inválido ou revogado.' });
      }
      if (!sub && req.method === 'GET') {
        if (!isMember) {
          const msgs = roomMsgsOf(room.id);
          return send(200, { room: roomSummary(room, me, { inviteValid }),
            members: [], membersOffset: 0, hasMoreMembers: false,
            messages: msgs.slice(-50).map(m => roomMessageOut(m, me)) });
        }
        const mLimit = Math.min(50, Math.max(1,
          Number(url.searchParams.get('membersLimit')) || 50));
        const mOffset = Math.max(0, Number(url.searchParams.get('membersOffset')) || 0);
        const rank = { owner: 0, admin: 1, moderator: 2, member: 3 };
        const byId = new Map(db.accounts.map(a => [a.id, a]));
        const mq = String(url.searchParams.get('membersQ') || '').trim().toLowerCase();
        const pool = mq ? room.members.filter(m => {
          const a = byId.get(m.id);
          return a && (a.name.toLowerCase().includes(mq) ||
            a.username.toLowerCase().includes(mq.replace(/^@/, '')));
        }) : room.members;
        const sorted = [...pool].sort((a, b) =>
          ((rank[a.role] ?? 3) - (rank[b.role] ?? 3)) ||
          String(a.joinedAt).localeCompare(String(b.joinedAt)));
        const members = sorted.slice(mOffset, mOffset + mLimit).map(m => {
          const a = byId.get(m.id);
          return { id: m.id, name: a ? a.name : 'Conta removida',
            handle: a ? a.username : '',
            avatarUrl: a ? (a.avatar || './assets/default_avatar.svg') : './assets/default_avatar.svg',
            role: m.role };
        });
        const msgs = roomMsgsOf(room.id);
        return send(200, { room: roomSummary(room, me), members,
          membersOffset: mOffset, hasMoreMembers: mOffset + mLimit < sorted.length,
          messages: msgs.slice(-50).map(m => roomMessageOut(m, me)) });
      }
      if (!sub && req.method === 'PATCH') {
        if (role !== 'owner' && role !== 'admin')
          return send(403, { error: 'Só o dono e admins editam o grupo ou canal.' });
        const nextName = body.name !== undefined ? String(body.name || '').trim() : room.name;
        const nextHandle = body.handle !== undefined
          ? (body.handle === null || String(body.handle).trim() === '' ? null
            : String(body.handle).trim().replace(/^@/, '').toLowerCase())
          : room.handle;
        if (roomReserved(nextName, nextHandle) && !roomOfficial(me) &&
            !roomReserved(room.name, room.handle))
          return send(403, { error: 'Nome reservado: Scorp é o canal oficial e só as contas oficiais podem usar esse nome.' });
        if (body.name !== undefined) {
          const name = String(body.name || '').trim();
          if (!name || name.length > 80)
            return send(400, { error: 'Nome: de 1 a 80 caracteres.' });
          room.name = name;
        }
        if (body.description !== undefined) {
          const description = String(body.description || '').trim();
          if (description.length > 280)
            return send(400, { error: 'Descrição: até 280 caracteres.' });
          room.description = description;
        }
        if (body.visibility !== undefined) {
          if (body.visibility !== 'public' && body.visibility !== 'private')
            return send(400, { error: 'Visibilidade inválida: use public ou private.' });
          room.visibility = body.visibility;
        }
        if (body.handle !== undefined) {
          if (body.handle === null || String(body.handle).trim() === '') room.handle = null;
          else {
            const handle = String(body.handle).trim().replace(/^@/, '').toLowerCase();
            if (!/^[a-z0-9_]{3,32}$/.test(handle))
              return send(400, { error: 'Handle: 3 a 32 caracteres, só letras minúsculas, números ou underline.' });
            if (rooms.some(r => r.id !== room.id && r.handle === handle))
              return send(409, { error: 'Esse handle já está em uso por outro grupo ou canal.' });
            room.handle = handle;
          }
        }
        if (body.photoUrl !== undefined) {
          const photo = roomPhotoCheck(body.photoUrl);
          if (!photo.ok)
            return send(400, { error: 'Foto inválida: envie uma imagem de até 300 KB pelo upload.' });
          room.photoUrl = photo.value;
        }
        room.updatedAt = new Date().toISOString();
        saveQuiet();
        emitRooms('updated', room.id);
        return send(200, { room: roomSummary(room, me) });
      }
      if (!sub && req.method === 'DELETE') {
        if (room.ownerId !== me.id)
          return send(403, { error: 'Só o dono apaga o grupo ou canal.' });
        db.rooms.rooms = rooms.filter(r => r.id !== room.id);
        delete db.roomMessages[room.id];
        saveQuiet();
        emitRooms('deleted', room.id);
        return send(200, { ok: true });
      }
      if (sub === 'join' && req.method === 'POST') {
        if (!isMember) {
          if (rateLimited('room-join:' + me.id, 60, 60 * 60 * 1000))
            return send(429, { error: 'Muitas entradas seguidas. Espere um pouco.' });
          room.members.push({ id: me.id, role: 'member', joinedAt: new Date().toISOString() });
          room.updatedAt = new Date().toISOString();
          saveQuiet();
          emitRooms('joined', room.id);
        }
        return send(200, { room: roomSummary(room, me) });
      }
      if (sub === 'leave' && req.method === 'POST') {
        if (room.ownerId === me.id)
          return send(400, { error: 'O dono não sai do grupo ou canal: apague para encerrar.' });
        if (isMember) {
          room.members = room.members.filter(m => m.id !== me.id);
          room.updatedAt = new Date().toISOString();
          saveQuiet();
          emitRooms('left', room.id);
        }
        return send(200, { room: roomSummary(room, me, { inviteValid }) });
      }
      if (sub === 'pin' && !mid && req.method === 'POST') {
        if (!['owner', 'admin', 'moderator'].includes(role))
          return send(403, { error: 'Só o dono, admins e moderadores fixam mensagens.' });
        const messageId = String(body.messageId || '');
        if (!messageId)
          return send(400, { error: 'Informe messageId para fixar.' });
        const msg = roomMsgsOf(room.id).find(m => m.id === messageId);
        if (!msg) return send(404, { error: 'Mensagem não encontrada nesta sala.' });
        room.pinnedMessage = roomPinnedSnapshot(msg);
        room.updatedAt = new Date().toISOString();
        saveQuiet();
        emitRooms('pinned', room.id);
        return send(200, { room: roomSummary(room, me),
          pinnedMessage: room.pinnedMessage });
      }
      if (sub === 'pin' && !mid && req.method === 'DELETE') {
        if (!['owner', 'admin', 'moderator'].includes(role))
          return send(403, { error: 'Só o dono, admins e moderadores desafixam mensagens.' });
        room.pinnedMessage = null;
        room.updatedAt = new Date().toISOString();
        saveQuiet();
        emitRooms('unpinned', room.id);
        return send(200, { ok: true, room: roomSummary(room, me),
          pinnedMessage: null });
      }
      if (sub === 'invite' && !mid && req.method === 'POST') {
        if (room.ownerId !== me.id)
          return send(403, { error: 'Só o dono gera o link de convite.' });
        room.inviteCode = crypto.randomBytes(16).toString('hex');
        room.updatedAt = new Date().toISOString();
        saveQuiet();
        emitRooms('invite', room.id);
        return send(200, { room: roomSummary(room, me),
          inviteCode: room.inviteCode });
      }
      if (sub === 'invite' && !mid && req.method === 'DELETE') {
        if (room.ownerId !== me.id)
          return send(403, { error: 'Só o dono revoga o link de convite.' });
        room.inviteCode = null;
        room.updatedAt = new Date().toISOString();
        saveQuiet();
        emitRooms('invite-revoked', room.id);
        return send(200, { ok: true, room: roomSummary(room, me),
          inviteCode: null });
      }
      if (sub === 'members' && mid && roomM[4] === 'role' && req.method === 'PATCH') {
        if (role !== 'owner' && role !== 'admin')
          return send(403, { error: 'Só o dono e admins mudam cargos.' });
        const newRole = String(body.role || '');
        if (!['admin', 'moderator', 'member'].includes(newRole))
          return send(400, { error: 'Cargo inválido: use admin, moderator ou member.' });
        const target = (room.members || []).find(m => m.id === mid);
        if (!target) return send(404, { error: 'Membro não encontrado nesta sala.' });
        if (target.id === room.ownerId || target.role === 'owner')
          return send(403, { error: 'O cargo do dono não muda.' });
        if (role === 'admin' && target.role === 'admin')
          return send(403, { error: 'Admin não mexe no cargo de outro admin.' });
        target.role = newRole;
        room.updatedAt = new Date().toISOString();
        saveQuiet();
        emitRooms('role', room.id);
        return send(200, { room: roomSummary(room, me),
          member: { id: target.id, role: target.role } });
      }
      if (sub === 'messages' && !mid && req.method === 'POST') {
        if (!isMember)
          return send(403, { error: 'Entre no grupo ou canal para participar.' });
        if (room.kind === 'channel' && role !== 'owner' && role !== 'admin')
          return send(403, { error: 'Num canal, só o dono e admins publicam.' });
        const text = String(body.text || '').trim();
        let imageUrl = null, imageW = null, imageH = null;
        if (body.imageUrl) {
          const im = /^\/api\/uploads\/([a-f0-9]{20})$/
            .exec(String(body.imageUrl));
          const meta = im && db.uploads ? db.uploads[im[1]] : null;
          const size = meta
            ? Math.floor(String(meta.data || '').length * 3 / 4) : 0;
          if (!meta || !String(meta.type || '').startsWith('image/'))
            return send(400, { error: 'Imagem inválida. Envie de novo.' });
          if (size > 1500000)
            return send(413, { error: 'Imagem maior que 1,5 MB. Envie uma menor.' });
          if (meta.roomId && meta.roomId !== room.id)
            return send(403, { error: 'Essa imagem pertence a outra conversa.' });
          imageUrl = String(body.imageUrl);
          imageW = Math.min(4000, Math.max(1, Number(body.imageW) || 0)) || null;
          imageH = Math.min(4000, Math.max(1, Number(body.imageH) || 0)) || null;
          meta.roomId = room.id; meta.ownerId = me.id;
        }
        if ((!text && !imageUrl) || text.length > 2000)
          return send(400, { error: 'Mensagem: de 1 a 2000 caracteres.' });
        const rlKey = 'room-msg:' + me.id + ':' + room.id;
        if (rateCheck(rlKey, 90, 60 * 1000))
          return send(429, { error: 'Muitas mensagens seguidas. Espere um pouco.' });
        rateRecord(rlKey, 60 * 1000);
        const msgs = roomMsgsOf(room.id);
        const atMs = Math.max(Date.now(), (room.lastAtMs || 0) + 1);
        room.lastAtMs = atMs;
        const msg = { id: 'rm_' + crypto.randomBytes(8).toString('hex'), roomId: room.id,
          authorId: me.id, authorName: me.name, authorHandle: me.username,
          authorAvatar: me.avatar || './assets/default_avatar.svg',
          text, at: new Date(atMs).toISOString(), atMs,
          seq: room.nextSeq = (room.nextSeq || 1), reactions: {},
          imageUrl, imageW, imageH,
          replyTo: (() => { const rid = String(body.replyToId || '');
            if (!rid) return null;
            const orig = msgs.find(m => m.id === rid);
            if (!orig) return undefined;
            const oa = db.accounts.find(x => x.id === orig.authorId);
            return { id: orig.id, authorId: orig.authorId,
              authorName: oa ? oa.name : (orig.authorName || 'Conta removida'),
              authorHandle: oa ? oa.username : (orig.authorHandle || ''),
              imageUrl: orig.imageUrl || null,
              text: String(orig.text || '').slice(0, 200) }; })() };
        if (msg.replyTo === undefined)
          return send(400, { error: 'A mensagem respondida não existe mais nesta conversa.' });
        room.nextSeq++;
        msgs.push(msg);
        room.lastMessage = { text: (imageUrl
            ? (text ? 'Foto · ' + text : 'Foto') : text).slice(0, 200),
          at: msg.at, authorName: me.name };
        room.updatedAt = msg.at;
        if (msgs.length > ROOM_MSG_CAP) db.roomMessages[room.id] = msgs.slice(-ROOM_MSG_CAP);
        saveQuiet();
        saveQuiet();
        emitRooms('message', room.id);
        return send(201, { message: roomMessageOut(msg, me) });
      }
      if (sub === 'messages' && !mid && req.method === 'GET') {
        if (!isMember)
          return send(403, { error: 'Entre no grupo ou canal para ler as mensagens.' });
        const limit = Math.min(100, Math.max(1,
          Number(url.searchParams.get('limit')) || 50));
        const msgs = roomMsgsOf(room.id);
        const before = url.searchParams.get('before');
        const after = url.searchParams.get('after');
        const cursorIdx = (cursor) => {
          const i = msgs.findIndex(m => m.id === cursor);
          if (i >= 0) return i;
          const ts = /^\d+$/.test(cursor) ? Number(cursor) : Date.parse(cursor);
          if (!Number.isFinite(ts)) return -2;
          return msgs.findIndex(m => (m.atMs || Date.parse(m.at)) >= ts);
        };
        let slice;
        if (before) {
          const i = cursorIdx(before);
          if (i === -2) return send(400, { error: 'Cursor before inválido: use o id ou o horário da mensagem.' });
          slice = msgs.slice(0, i < 0 ? msgs.length : i).slice(-limit);
        } else if (after) {
          const i = cursorIdx(after);
          if (i === -2) return send(400, { error: 'Cursor after inválido: use o id ou o horário da mensagem.' });
          const start = msgs.some(m => m.id === after) ? i + 1 : (i < 0 ? msgs.length : i);
          slice = msgs.slice(start, start + limit);
        } else slice = msgs.slice(-limit);
        return send(200, { messages: slice.map(m => roomMessageOut(m, me)) });
      }
      if (sub === 'messages' && mid && !roomM[4] && req.method === 'DELETE') {
        if (!isMember)
          return send(403, { error: 'Entre no grupo ou canal para participar.' });
        const msgs = roomMsgsOf(room.id);
        const msg = msgs.find(m => m.id === mid);
        if (!msg) return send(404, { error: 'Mensagem não encontrada.' });
        if (msg.authorId !== me.id &&
            !['owner', 'admin', 'moderator'].includes(role))
          return send(403, { error: 'Só o autor, o dono, admins e moderadores apagam a mensagem.' });
        if (room.pinnedMessage && room.pinnedMessage.id === mid)
          room.pinnedMessage = null;
        db.roomMessages[room.id] = msgs.filter(m => m.id !== mid);
        if (msg.imageUrl) {
          const im = /^\/api\/uploads\/([a-f0-9]{20})$/
            .exec(String(msg.imageUrl));
          if (im && db.uploads) delete db.uploads[im[1]];
        }
        const kept = db.roomMessages[room.id];
        saveQuiet();
        const last = kept[kept.length - 1];
        room.lastMessage = last ? { text: last.text.slice(0, 200),
          at: last.at, authorName: last.authorName || '' } : null;
        room.updatedAt = new Date().toISOString();
        saveQuiet();
        emitRooms('message-deleted', room.id);
        return send(200, { ok: true });
      }
      if (sub === 'messages' && mid && roomM[4] === 'react' && req.method === 'POST') {
        if (!isMember)
          return send(403, { error: 'Entre no grupo ou canal para reagir.' });
        let emoji = String(body.emoji || '');
        if (emoji === '❤') emoji = '❤️';
        if (!ROOM_REACTIONS.includes(emoji))
          return send(400, { error: 'Reação não permitida. Use ❤️ 👍 🔥 😂 😮 ou 😢.' });
        const rlKey = 'room-react:' + me.id;
        if (rateCheck(rlKey, 120, 60 * 1000))
          return send(429, { error: 'Muitas reações seguidas. Espere um pouco.' });
        rateRecord(rlKey, 60 * 1000);
        const msgs = roomMsgsOf(room.id);
        const msg = msgs.find(m => m.id === mid);
        if (!msg) return send(404, { error: 'Mensagem não encontrada.' });
        msg.reactions = msg.reactions || {};
        const had = (msg.reactions[emoji] || []).includes(me.id);
        for (const e of Object.keys(msg.reactions))
          msg.reactions[e] = msg.reactions[e].filter(id => id !== me.id);
        if (!had) (msg.reactions[emoji] = msg.reactions[emoji] || []).push(me.id);
        if (msgs.length > ROOM_MSG_CAP) db.roomMessages[room.id] = msgs.slice(-ROOM_MSG_CAP);
        saveQuiet();
        emitRooms('reaction', room.id);
        return send(200, { message: roomMessageOut(msg, me) });
      }
      return send(405, { error: 'Método não suportado nesta rota.' });
    }
    if (path.startsWith('/api/admin/'))
      return send(403, { error: 'Acesso restrito à equipe autorizada do Scørp.' });
    return send(404, { error: 'Rota não existe na API de teste.', path });
  } catch (e) { console.error('erro interno:', e); return send(500, { error: 'Erro interno do servidor de teste. Tente de novo.' }); }
});
server.requestTimeout = 120_000; server.headersTimeout = 30_000;
// Render manda SIGTERM ao reiniciar/dormir: tenta gravar a persistência antes.
process.on('SIGTERM', async () => { try { await persistNow(); } catch {} process.exit(0); });
server.listen(PORT, () => console.log(`Scørp TEST API em http://localhost:${PORT} (descartável)`));
