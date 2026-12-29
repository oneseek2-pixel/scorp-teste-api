// Smoke test do servidor de teste — sem dependências, sem rede externa.
// Sobe um mock da API do GitHub (persistência) + o server.mjs, exercita
// cadastro/login/me/posts/DM/upload/erros/rate-limit e simula restart
// (mata o processo, apaga o arquivo local, sobe de novo e loga).
// Rodar: node tests/smoke.mjs   (exit != 0 se algo falhar)
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; console.log('FALHA ' + name + (extra ? ' — ' + extra : '')); }
};

// ---- mock GitHub contents API (repo privado de dados) ----
let ghStore = null, ghSha = 0;
const gh = http.createServer((req, res) => {
  const chunks = []; req.on('data', c => chunks.push(c));
  req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET') {
      if (!ghStore) { res.writeHead(404); return res.end('{}'); }
      return res.end(JSON.stringify({ sha: 'sha' + ghSha, content: Buffer.from(ghStore).toString('base64') }));
    }
    if (req.method === 'PUT') {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      ghStore = Buffer.from(body.content, 'base64').toString('utf8');
      ghSha++;
      return res.end(JSON.stringify({ content: { sha: 'sha' + ghSha } }));
    }
    res.writeHead(405); res.end('{}');
  });
});
await new Promise(r => gh.listen(0, '127.0.0.1', r));
const GH_BASE = `http://127.0.0.1:${gh.address().port}`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scorp-test-'));
const DATA_FILE = path.join(tmp, 'data.json');
const PORT = 20000 + Math.floor(Math.random() * 20000);
const BASE = `http://127.0.0.1:${PORT}`;

function startServer(extraEnv = {}) {
  const proc = spawn('node', ['server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), DATA_FILE,
      GITHUB_TOKEN: 'token-de-teste-local', GITHUB_DATA_REPO: 'teste/dados',
      GITHUB_API_BASE: GH_BASE, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stderr.on('data', d => process.stderr.write('[server] ' + d));
  return proc;
}
async function waitHealth(proc) {
  for (let i = 0; i < 100; i++) {
    if (proc.exitCode !== null) throw new Error('servidor morreu na subida');
    try { const r = await fetch(BASE + '/api/health'); if (r.ok) return await r.json(); } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('health não respondeu');
}
const j = async (method, p, body, token) => {
  const r = await fetch(BASE + p, { method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  let data = null; try { data = await r.json(); } catch {}
  return { status: r.status, data, headers: r.headers };
};

let proc = startServer();
try {
  const h = await waitHealth(proc);
  ok('health version=15', h.version === 15, JSON.stringify(h));
  ok('health persistent=true (mock GitHub)', h.persistent === true && h.persistence === 'github');
  ok('health sem persistError', !h.persistError);

  ok('cadastro e-mail inválido -> 400', (await j('POST', '/api/auth/register',
    { username: 'ana_teste', email: 'nao-e-email', password: 'segredo1' })).status === 400);
  ok('cadastro senha curta -> 400', (await j('POST', '/api/auth/register',
    { username: 'ana_teste', email: 'ana@teste.dev', password: '123' })).status === 400);
  ok('cadastro usuário inválido -> 400', (await j('POST', '/api/auth/register',
    { username: 'a b!', email: 'ana@teste.dev', password: 'segredo1' })).status === 400);

  const regA = await j('POST', '/api/auth/register',
    { name: 'Ana Teste', username: 'ana_teste', email: 'ana@teste.dev', password: 'segredo1' });
  ok('cadastro A -> 200 + token', regA.status === 200 && !!regA.data.token, JSON.stringify(regA.data));
  const tokA = regA.data.token, idA = regA.data.user.id;
  const regB = await j('POST', '/api/auth/register',
    { name: 'Beto Teste', username: 'beto_teste', email: 'beto@teste.dev', password: 'segredo2' });
  ok('cadastro B -> 200', regB.status === 200);
  const tokB = regB.data.token, idB = regB.data.user.id;
  ok('cadastro duplicado -> 409', (await j('POST', '/api/auth/register',
    { username: 'ana_teste', email: 'outra@teste.dev', password: 'segredo1' })).status === 409);

  ok('login senha errada -> 401', (await j('POST', '/api/auth/login',
    { identifier: 'ana_teste', password: 'errada123' })).status === 401);
  const login = await j('POST', '/api/auth/login', { identifier: 'ana@teste.dev', password: 'segredo1' });
  ok('login por e-mail -> 200', login.status === 200 && login.data.user.username === 'ana_teste');
  const me = await j('GET', '/api/auth/me', undefined, tokA);
  ok('/me com token', me.data.authenticated === true && me.data.user.id === idA);
  const meAnon = await j('GET', '/api/auth/me');
  ok('/me sem token -> authenticated:false', meAnon.data.authenticated === false);

  ok('sync sem login -> 401', (await j('POST', '/api/sync', { posts: [] })).status === 401);
  ok('PUT state sem login -> 401', (await j('PUT', '/api/state', { posts: [] })).status === 401);
  ok('DELETE state logado -> 403 (não apaga p/ todos)',
    (await j('DELETE', '/api/state', undefined, tokA)).status === 403);

  const post = { id: 'post_smoke_1', authorId: idA, userId: idA, text: 'post do smoke test', createdAt: new Date().toISOString() };
  const dm = { id: 'conv_smoke_1', participantIds: [idA, idB],
    messages: [{ id: 'msg_smoke_1', senderId: idA, text: 'oi do smoke', createdAt: new Date().toISOString() }] };
  const sync = await j('POST', '/api/sync',
    { posts: [post], conversations: [dm], users: [{ id: 'u_falso', username: 'falso', verified: 'gold' }] }, tokA);
  ok('sync logado -> 200', sync.status === 200);
  const state = await j('GET', '/api/state', undefined, tokB);
  ok('post visível p/ outro usuário', state.data.posts.some(p => p.id === 'post_smoke_1'));
  ok('DM visível no state', state.data.conversations.some(c => c.id === 'conv_smoke_1'));
  ok('usuário falso do sync NÃO entrou', !state.data.users.some(u => u.id === 'u_falso'));
  ok('GET post por id', (await j('GET', '/api/posts/post_smoke_1')).data?.post?.id === 'post_smoke_1');
  ok('GET post inexistente -> 404', (await j('GET', '/api/posts/nada')).status === 404);
  ok('rota inexistente -> 404 honesto', (await j('GET', '/api/nao-existe')).status === 404);

  const badJson = await fetch(BASE + '/api/auth/login', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: '{quebrado' });
  ok('JSON inválido -> 400', badJson.status === 400);

  ok('premium código inválido -> 400',
    (await j('POST', '/api/premium/redeem', { code: 'NAO-EXISTE' }, tokA)).status === 400);
  ok('trocar senha p/ vazia -> 400', (await j('POST', '/api/auth/change-password',
    { currentPassword: 'segredo1', newPassword: '' }, tokA)).status === 400);

  // upload simples + Range
  const up = await fetch(BASE + '/api/upload', { method: 'POST',
    headers: { 'Content-Type': 'image/png', Authorization: 'Bearer ' + tokA },
    body: Buffer.from('PNGFAKE0123456789') });
  const upData = await up.json();
  ok('upload -> 200 + url', up.status === 200 && !!upData.url, JSON.stringify(upData));
  const got = await fetch(BASE + upData.url);
  ok('download do upload confere', (await got.text()) === 'PNGFAKE0123456789');
  const ranged = await fetch(BASE + upData.url, { headers: { Range: 'bytes=0-3' } });
  ok('Range -> 206 parcial', ranged.status === 206 && (await ranged.text()) === 'PNGF');
  ok('upload sem login -> 401', (await fetch(BASE + '/api/upload',
    { method: 'POST', body: 'x' })).status === 401);

  // upload em chunks
  const init = await j('POST', '/api/upload/chunk/init',
    { totalSize: 10, mimeType: 'video/mp4', filename: 'v.mp4' }, tokA);
  ok('chunk init -> 200', init.status === 200 && !!init.data.uploadId);
  const partAnon = await fetch(`${BASE}/api/upload/chunk/${init.data.uploadId}/0`,
    { method: 'POST', body: '12345' });
  ok('chunk parte sem login -> 401', partAnon.status === 401);
  const part = await fetch(`${BASE}/api/upload/chunk/${init.data.uploadId}/0`,
    { method: 'POST', headers: { Authorization: 'Bearer ' + tokA }, body: '12345' });
  ok('chunk parte logado -> 200', part.status === 200);
  const complete = await j('POST', `/api/upload/chunk/${init.data.uploadId}/complete`, {}, tokA);
  ok('chunk complete -> 200 kind=video', complete.status === 200 && complete.data.kind === 'video');
  ok('chunk >25MB no init -> 413', (await j('POST', '/api/upload/chunk/init',
    { totalSize: 30_000_000, mimeType: 'video/mp4' }, tokA)).status === 413);

  // rate limit de login (identificador próprio p/ não travar o resto)
  let lastStatus = 0;
  for (let i = 0; i < 21; i++)
    lastStatus = (await j('POST', '/api/auth/login',
      { identifier: 'ninguem@teste.dev', password: 'tentativa' + i })).status;
  ok('rate-limit login -> 429 após 20 tentativas', lastStatus === 429, 'status=' + lastStatus);

  // espera a persistência gravar no mock antes do restart simulado
  let persisted = false;
  for (let i = 0; i < 50 && !persisted; i++) {
    const hh = await (await fetch(BASE + '/api/health')).json();
    persisted = !!hh.lastPersistAt && !hh.persistError;
    if (!persisted) await new Promise(r => setTimeout(r, 300));
  }
  ok('persistência gravou (lastPersistAt)', persisted);
  ok('banco foi p/ o mock GitHub', !!ghStore && ghStore.includes('ana_teste'));

  // ---- restart simulado: mata, apaga arquivo local, sobe de novo ----
  proc.kill('SIGTERM');
  await new Promise(r => proc.on('exit', r));
  fs.rmSync(DATA_FILE, { force: true });
  proc = startServer();
  const h2 = await waitHealth(proc);
  ok('após restart: health persistent + contas voltaram (2 + 41 oficiais v39)', h2.persistent === true && h2.users === 43,
    JSON.stringify(h2));
  const login2 = await j('POST', '/api/auth/login', { identifier: 'ana_teste', password: 'segredo1' });
  ok('após restart: login na mesma conta', login2.status === 200);
  const meOld = await j('GET', '/api/auth/me', undefined, tokA);
  ok('após restart: sessão antiga continua válida', meOld.data.authenticated === true);
  const state2 = await j('GET', '/api/state', undefined, login2.data.token);
  ok('após restart: post e DM voltaram',
    state2.data.posts.some(p => p.id === 'post_smoke_1') &&
    state2.data.conversations.some(c => c.id === 'conv_smoke_1'));
  const upAfter = await fetch(BASE + upData.url);
  ok('após restart: upload voltou', upAfter.status === 200 && (await upAfter.text()) === 'PNGFAKE0123456789');
  proc.kill('SIGTERM');
  await new Promise(r => proc.on('exit', r));

  // ---- sem envs de persistência: health honesto ----
  proc = startServer({ GITHUB_TOKEN: '', GITHUB_DATA_REPO: '' });
  const h3 = await waitHealth(proc);
  ok('sem env: persistent=false, disposable=true, version=15',
    h3.persistent === false && h3.disposable === true && h3.version === 15, JSON.stringify(h3));
  proc.kill('SIGTERM');
  await new Promise(r => proc.on('exit', r));
} finally {
  try { proc.kill('SIGKILL'); } catch {}
  gh.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`\n${pass} passaram, ${fail} falharam`);
process.exit(fail ? 1 : 0);
