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
const checkPw = (pw, a) => { try { return crypto.timingSafeEqual(
  Buffer.from(crypto.scryptSync(pw, a.salt, 64).toString('hex')), Buffer.from(a.hash)); }
  catch { return false; } };
const pubUser = (a) => ({
  id: a.id, name: a.name, username: a.username, email: a.email, phone: '',
  bio: a.bio || '', avatar: a.avatar || './assets/default_avatar.svg', banner: a.banner || '',
  location: a.location || '', website: a.website || '', birthDate: a.birthDate || '', joinedDate: 'dezembro de 2026',
  verified: (a.premiumTier==='premium' && a.premiumExpiresAt && Date.parse(a.premiumExpiresAt)>Date.now()) ? 'blue' : 'none', followersCount: 0, followingCount: 0,
  premiumTier: (a.premiumTier==='premium' && a.premiumExpiresAt && Date.parse(a.premiumExpiresAt)>Date.now()) ? 'premium' : 'none', premiumExpiresAt: a.premiumExpiresAt || null, premiumActivatedAt: a.premiumActivatedAt || null, premiumDurationDays: a.premiumDurationDays || null,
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
        delete safe.verified; delete safe.premiumTier;
        delete safe.premiumExpiresAt; delete safe.isBot;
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
const clientIp = (req) => String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
  || req.socket.remoteAddress || '?';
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
      return send(200, { ok: true, status: 'test-environment', disposable: !configured, version: 10, persistence: PERSIST, persistenceConfigured: configured, persistent: configured && !persistError, persistError, lastPersistAt, users: db.accounts.length, posts: db.state.posts.length }); }
    if (path === '/api/geo') return send(200, { countryCode: 'BR', language: 'pt-BR' });
    if (path === '/api/auth/providers' || path === '/api/security/status')
      return send(200, { providers: [], oauthProviders: [] });
    if (path === '/api/auth/check-username') {
      const u = (url.searchParams.get('username') || '').replace(/^@/, '').toLowerCase();
      return send(200, { available: !!u && !db.accounts.some(a => a.username.toLowerCase() === u), normalized: u });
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
    if (path === '/api/events') { // SSE mínimo: heartbeat
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
      res.write(`data: ${JSON.stringify({ type: 'hello', test: true })}\n\n`);
      const t = setInterval(() => res.write(': ping\n\n'), 25000);
      req.on('close', () => clearInterval(t)); return;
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
    if (path.startsWith('/api/admin/'))
      return send(403, { error: 'Acesso restrito à equipe autorizada do Scørp.' });
    return send(404, { error: 'Rota não existe na API de teste.', path });
  } catch (e) { console.error('erro interno:', e); return send(500, { error: 'Erro interno do servidor de teste. Tente de novo.' }); }
});
server.requestTimeout = 120_000; server.headersTimeout = 30_000;
// Render manda SIGTERM ao reiniciar/dormir: tenta gravar a persistência antes.
process.on('SIGTERM', async () => { try { await persistNow(); } catch {} process.exit(0); });
server.listen(PORT, () => console.log(`Scørp TEST API em http://localhost:${PORT} (descartável)`));
