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
import { createXApi } from './x-api.mjs';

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
  const r = await fetch(`https://api.github.com/repos/${GH_REPO}/contents/${GH_PATH}`,
    { headers: { Authorization: `Bearer ${GH_TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'scorp-teste-api' } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`GitHub load ${r.status}`);
  const j = await r.json();
  return { sha: j.sha, data: JSON.parse(Buffer.from(j.content, 'base64').toString('utf8')) };
}
let ghSha = null;
async function ghSave() {
  const body = { message: 'scorp teste: persistir banco', content: Buffer.from(JSON.stringify(db)).toString('base64'),
    ...(ghSha ? { sha: ghSha } : {}) };
  const r = await fetch(`https://api.github.com/repos/${GH_REPO}/contents/${GH_PATH}`,
    { method: 'PUT', headers: { Authorization: `Bearer ${GH_TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'scorp-teste-api', 'Content-Type': 'application/json' },
      body: JSON.stringify(body) });
  if (r.status === 409 || r.status === 422) { const cur = await ghLoad(); ghSha = cur?.sha || null; return ghSave(); }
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
  try { fs.writeFileSync(DATA_FILE, JSON.stringify(db)); } catch {}
  clearTimeout(saveTimer); saveTimer = setTimeout(persistNow, 1500); };

const xApi = createXApi({ db, save: () => save() });
const hashPw = (pw, salt = crypto.randomBytes(16).toString('hex')) =>
  ({ salt, hash: crypto.scryptSync(pw, salt, 64).toString('hex') });
const checkPw = (pw, a) => crypto.timingSafeEqual(
  Buffer.from(crypto.scryptSync(pw, a.salt, 64).toString('hex')), Buffer.from(a.hash));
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
  if (i >= 0) db.state.users[i] = { ...db.state.users[i], ...u }; else db.state.users.push(u);
}
function newSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions[crypto.createHash('sha256').update(token).digest('hex')] = userId;
  return token;
}
function authUser(req) {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
  if (!m) return null;
  const uid = db.sessions[crypto.createHash('sha256').update(m[1].trim()).digest('hex')];
  return db.accounts.find(a => a.id === uid) || null;
}
const COLLECTIONS = ['posts','users','spaces','communities','lists','conversations','notifications',
  'creatorSubscriptions','creatorTips','creatorPayouts','drafts','scheduledPosts','bookmarkFolders','trends','supportTickets','lgpdRequests','reports'];
function mergeSync(body) {
  const s = db.state;
  for (const c of COLLECTIONS) {
    if (!Array.isArray(body[c])) continue;
    const map = new Map((s[c] || []).map(x => [x.id, x]));
    for (const item of body[c]) if (item && item.id) map.set(item.id, { ...map.get(item.id), ...item });
    s[c] = [...map.values()];
  }
  if (body.followEdges && typeof body.followEdges === 'object')
    s.followEdges = { ...s.followEdges, ...body.followEdges };
  for (const k of ['deletedPostIds','deletedSpaceIds','deletedListIds','deletedMessageIds','closeFriendIds','closeFriendOfIds','mutedUserIds','blockedUserIds','hiddenPostIds','hiddenTrendIds','recentSearches'])
    if (Array.isArray(body[k])) s[k] = [...new Set([...(s[k] || []), ...body[k]])];
  if (body.settings) s.settings = { ...s.settings, ...body.settings };
  if (body.userPreferences) s.userPreferences = { ...s.userPreferences, ...body.userPreferences };
  if (body.liveStudio) s.liveStudio = { ...s.liveStudio, ...body.liveStudio };
  if (body.clearedConversations) s.clearedConversations = { ...s.clearedConversations, ...body.clearedConversations };
  const del = new Set(s.deletedPostIds || []);
  s.posts = s.posts.filter(p => !del.has(p.id));
  // contas registradas sempre presentes no diretório
  for (const a of db.accounts) syncUserIntoState(a);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const send = (code, obj, extra = {}) => {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': req.headers.origin || '*', 'Access-Control-Allow-Credentials': 'true', 'Vary': 'Origin',
      'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Filename,If-None-Match',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
      'Access-Control-Expose-Headers': 'X-State-Updated-At', 'Cache-Control': 'no-store', ...extra });
    res.end(obj === null ? '' : JSON.stringify(obj));
  };
  if (req.method === 'OPTIONS') return send(204, null);
  const chunks = []; for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks);
  let body = {}; try { body = JSON.parse(raw.toString() || '{}'); } catch {}
  const me = authUser(req);
  const authReply = (a) => { syncUserIntoState(a); const token = newSession(a.id); save();
    return send(200, { authenticated: true, user: pubUser(a), token, sessionToken: token }); };

  try {
    if (path === '/api/health') return send(200, { ok: true, status: 'test-environment', disposable: true, version: 3, persistence: PERSIST, persistent: PERSIST !== 'arquivo-local-descartavel', persistError, lastPersistAt, users: db.accounts.length, posts: db.state.posts.length });
    if (path === '/api/geo') return send(200, { countryCode: 'BR', language: 'pt-BR' });
    if (path === '/api/auth/providers' || path === '/api/security/status')
      return send(200, { providers: [], oauthProviders: [] });
    if (path === '/api/auth/check-username') {
      const u = (url.searchParams.get('username') || '').replace(/^@/, '').toLowerCase();
      return send(200, { available: !!u && !db.accounts.some(a => a.username.toLowerCase() === u), normalized: u });
    }
    if (path === '/api/auth/register' && req.method === 'POST') {
      const username = String(body.username || '').replace(/^@/, '').trim();
      const email = String(body.email || '').trim().toLowerCase();
      if (!username || !email || !body.password) return send(400, { error: 'Preencha nome de usuário, e-mail e senha.' });
      if (db.accounts.some(a => a.username.toLowerCase() === username.toLowerCase()))
        return send(409, { error: 'Esse @usuário já existe no ambiente de teste.' });
      if (db.accounts.some(a => a.email === email))
        return send(409, { error: 'Esse e-mail já tem conta no ambiente de teste.' });
      const a = { id: 'u_' + crypto.randomBytes(8).toString('hex'),
        name: String(body.name || username), username, email,
        bio: body.bio || '', avatar: body.avatar || './assets/default_avatar.svg',
        publicKeyJwk: body.publicKeyJwk || null, ...hashPw(String(body.password)) };
      db.accounts.push(a); return authReply(a);
    }
    if ((path === '/api/auth/login' || path === '/api/auth/social') && req.method === 'POST') {
      const idf = String(body.identifier || body.email || '').replace(/^@/, '').trim().toLowerCase();
      const a = db.accounts.find(x => x.email === idf || x.username.toLowerCase() === idf);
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
        for (const k of Object.keys(db.sessions)) if (db.sessions[k] === me.id) delete db.sessions[k];
      save(); return send(200, { ok: true });
    }
    if (path === '/api/auth/profile' && req.method === 'PATCH') {
      if (!me) return send(401, { error: 'Não autenticado.' });
      for (const k of ['name','bio','avatar','banner','location','website','birthDate']) if (typeof body[k] === 'string') me[k] = body[k];
      syncUserIntoState(me); save(); return send(200, { ok: true, user: pubUser(me) });
    }
    if (path === '/api/auth/username' && req.method === 'PATCH') {
      if (!me) return send(401, { error: 'Não autenticado.' });
      const u = String(body.username || '').replace(/^@/, '').trim();
      if (!u || db.accounts.some(a => a.id !== me.id && a.username.toLowerCase() === u.toLowerCase()))
        return send(409, { error: 'Usuário indisponível.' });
      me.username = u; syncUserIntoState(me); save(); return send(200, { ok: true });
    }
    if (path === '/api/auth/change-password' && req.method === 'POST') {
      if (!me || !checkPw(String(body.currentPassword || ''), me)) return send(401, { error: 'Senha atual errada.' });
      Object.assign(me, hashPw(String(body.newPassword || ''))); save(); return send(200, { ok: true });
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
      mergeSync(body); save();
      return send(200, { ok: true, state: db.state }, { 'X-State-Updated-At': db.updatedAt });
    }
    if (path === '/api/state' && req.method === 'DELETE') {
      if (!me) return send(401, { error: 'Não autenticado.' });
      db.state = emptyState(); for (const a of db.accounts) syncUserIntoState(a); save();
      return send(200, { ok: true });
    }
    if (path === '/api/sync' && req.method === 'POST') {
      mergeSync(body); save();
      return send(200, { ok: true, state: { ...db.state, currentUserId: me ? me.id : '' } },
        { 'X-State-Updated-At': db.updatedAt });
    }
    if (path === '/api/posts' && req.method === 'POST') {
      if (!me) return send(401, { error: 'Faça login para postar no teste.' });
      mergeSync({ posts: Array.isArray(body.posts) ? body.posts : [] }); save();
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
      const CODES = ['SCORP-VIP-2026','SCORP-GOLD-91X','SCORP-ELITE-77K','SCORP-PRIME-42M','SCORP-STAR-88Z','SCORP-FOUNDER-01'];
      const code = String(body.code || '').trim().toUpperCase().replace(/\s+/g, '');
      if (!CODES.includes(code)) return send(400, { error: 'Código inválido. Verifique e tente novamente.', codeStatus: 'invalid' });
      db.premiumUsedCodes = db.premiumUsedCodes || {};
      const usedBy = db.premiumUsedCodes[code];
      if (usedBy && usedBy !== me.id) return send(409, { error: 'Este código já foi utilizado e não está mais disponível.', codeStatus: 'already_used' });
      if (!usedBy) {
        const now = Date.now();
        me.premiumTier = 'premium'; me.premiumActivatedAt = new Date(now).toISOString();
        me.premiumExpiresAt = new Date(now + 30*24*60*60*1000).toISOString(); me.premiumDurationDays = 30;
        db.premiumUsedCodes[code] = me.id;
      }
      syncUserIntoState(me); save();
      return send(200, { ok: true, codeStatus: usedBy ? 'already_redeemed' : 'redeemed', durationDays: 30, expiresAt: me.premiumExpiresAt, user: pubUser(me) });
    }
    if (path === '/api/upload' && req.method === 'POST') {
      if (!me) return send(401, { error: 'Não autenticado.' });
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
      globalThis.__chunks[cid] = { parts: [], mime: String(body.mimeType || ''), name: String(body.filename || '') };
      return send(200, { uploadId: cid, chunkSize: 2 * 1024 * 1024 });
    }
    const chM = /^\/api\/upload\/chunk\/([^/]+)\/(\d+)$/.exec(path);
    if (chM && req.method === 'POST' && globalThis.__chunks && globalThis.__chunks[chM[1]]) {
      globalThis.__chunks[chM[1]].parts[Number(chM[2])] = raw;
      return send(200, { ok: true });
    }
    const ccM = /^\/api\/upload\/chunk\/([^/]+)\/complete$/.exec(path);
    if (ccM && req.method === 'POST' && globalThis.__chunks && globalThis.__chunks[ccM[1]]) {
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
        'Access-Control-Allow-Origin': req.headers.origin || '*',
        'Access-Control-Allow-Credentials': 'true',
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
    if (await xApi.handle({ path, method: req.method, url, body, raw, me, send })) return;
    return send(404, { error: 'Rota não existe na API de teste.', path });
  } catch (e) { return send(500, { error: String(e && e.message || e) }); }
});
server.listen(PORT, () => console.log(`Scørp TEST API em http://localhost:${PORT} (descartável)`));
