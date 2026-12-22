// Testes da integração X com respostas SIMULADAS locais (sem chave real).
// Não provam a API real — provam nosso código: auth, erros, rate limit, cifra.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createXApi, encryptToken, decryptToken, pkcePair } from '../x-api.mjs';

const KEY = 'a'.repeat(64);
const env = { X_BEARER_TOKEN: 'bearer-teste', X_CLIENT_ID: 'cid', X_CLIENT_SECRET: 'segredo',
  X_REDIRECT_URI: 'https://exemplo.test/api/x/oauth/callback', X_TOKEN_KEY: KEY, X_API_BASE: 'https://mock.x' };
const jsonRes = (status, obj, headers = {}) => new Response(JSON.stringify(obj),
  { status, headers: { 'Content-Type': 'application/json', ...headers } });

function harness(fetchImpl, e = env) {
  const db = {};
  const api = createXApi({ env: e, fetchImpl, db, save: () => {}, log: { info() {}, error() {} } });
  const call = async (path, { method = 'GET', body = {}, me = { id: 'u1' }, raw = Buffer.alloc(0) } = {}) => {
    let out;
    await api.handle({ path: path.split('?')[0], method, url: new URL('http://x' + path), body, raw, me,
      send: (code, obj) => { out = { code, obj }; } });
    return out;
  };
  return { api, db, call };
}

test('cifra de token ida e volta, e chave errada falha', () => {
  const packed = encryptToken(env, 'token-secreto');
  assert.notEqual(packed.includes('token-secreto'), true);
  assert.equal(decryptToken(env, packed), 'token-secreto');
  assert.throws(() => decryptToken({ X_TOKEN_KEY: 'b'.repeat(64) }, packed));
  assert.throws(() => encryptToken({}, 'x'));
});

test('PKCE gera verifier e challenge diferentes', () => {
  const { verifier, challenge } = pkcePair();
  assert.ok(verifier.length > 40 && challenge.length > 40 && verifier !== challenge);
});

test('sem chaves: status honesto e leitura desligada com 503', async () => {
  const { call } = harness(async () => { throw new Error('não devia chamar'); }, {});
  const st = await call('/api/x/status');
  assert.equal(st.code, 200); assert.equal(st.obj.anyConfigured, false); assert.equal(st.obj.connected, false);
  const tr = await call('/api/x/trends', { me: null });
  assert.equal(tr.code, 503); assert.equal(tr.obj.code, 'x_not_configured');
});

test('leitura pública usa bearer app-only e cacheia 60s', async () => {
  let calls = 0;
  const { call } = harness(async (url, opts) => {
    calls++;
    assert.equal(opts.headers.Authorization, 'Bearer bearer-teste');
    assert.match(String(url), /\/2\/tweets\/search\/recent\?query=futebol/);
    return jsonRes(200, { data: [{ id: '1', text: 'oi' }] });
  });
  const a = await call('/api/x/search/posts?q=futebol');
  const b = await call('/api/x/search/posts?q=futebol');
  assert.equal(a.code, 200); assert.equal(b.code, 200); assert.equal(calls, 1);
});

test('429 vira rate limit com retryAfter; 402 vira créditos esgotados', async () => {
  const reset = Math.floor(Date.now() / 1000) + 120;
  let mode = 429;
  const { call } = harness(async () => mode === 429
    ? jsonRes(429, { title: 'Too Many Requests' }, { 'x-rate-limit-reset': String(reset) })
    : jsonRes(402, { detail: 'credits depleted' }));
  const r = await call('/api/x/trends?woeid=1');
  assert.equal(r.code, 429); assert.equal(r.obj.code, 'x_rate_limited');
  assert.ok(r.obj.retryAfterSeconds > 60 && r.obj.retryAfterSeconds <= 120);
  mode = 402;
  const c = await call('/api/x/search/users?q=ana');
  assert.equal(c.code, 402); assert.equal(c.obj.code, 'x_credits_depleted');
});

test('OAuth PKCE completo: start, callback, postar, refresh expirado', async () => {
  const seen = [];
  const { call, db } = harness(async (url, opts) => {
    const u = String(url); seen.push(u);
    if (u.endsWith('/2/oauth2/token')) {
      const form = new URLSearchParams(opts.body);
      if (form.get('grant_type') === 'refresh_token') {
        assert.equal(form.get('refresh_token'), 'refresh-1');
        return jsonRes(200, { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 7200, scope: 'tweet.write' });
      }
      assert.equal(form.get('grant_type'), 'authorization_code');
      assert.ok(form.get('code_verifier'));
      assert.match(opts.headers.Authorization, /^Basic /);
      return jsonRes(200, { access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 7200, scope: 'tweet.write' });
    }
    if (u.includes('/2/users/me')) {
      assert.equal(opts.headers.Authorization, 'Bearer access-1');
      return jsonRes(200, { data: { id: '999', username: 'italo', name: 'Italo' } });
    }
    if (u.endsWith('/2/tweets')) {
      assert.ok(['Bearer access-1', 'Bearer access-2'].includes(opts.headers.Authorization));
      assert.equal(JSON.parse(opts.body).text, 'oi da Scørp');
      return jsonRes(201, { data: { id: '123', text: 'oi da Scørp' } });
    }
    throw new Error('url inesperada ' + u);
  });
  const start = await call('/api/x/oauth/start');
  assert.equal(start.code, 200);
  const authUrl = new URL(start.obj.authorizeUrl);
  assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
  assert.match(authUrl.searchParams.get('scope'), /offline\.access/);
  const state = authUrl.searchParams.get('state');
  const cb = await call(`/api/x/oauth/callback?code=abc&state=${state}`, { me: null });
  assert.equal(cb.code, 200); assert.equal(cb.obj.username, 'italo');
  // token guardado cifrado, nunca em claro
  assert.equal(JSON.stringify(db).includes('access-1'), false);
  const post = await call('/api/x/posts', { method: 'POST', body: { text: 'oi da Scørp' } });
  assert.equal(post.code, 201);
  // expira e força refresh
  db.xConnections.u1.expiresAt = Date.now() - 1000;
  const post2 = await call('/api/x/posts', { method: 'POST', body: { text: 'oi da Scørp' } });
  assert.equal(post2.code, 201);
  assert.ok(seen.filter((u) => u.endsWith('/2/oauth2/token')).length >= 2);
});

test('state inválido e post sem conexão são recusados sem chamar o X', async () => {
  const { call } = harness(async () => { throw new Error('não devia chamar'); });
  const cb = await call('/api/x/oauth/callback?code=abc&state=errado', { me: null });
  assert.equal(cb.code, 400);
  const post = await call('/api/x/posts', { method: 'POST', body: { text: 'oi' } });
  assert.equal(post.code, 409); assert.equal(post.obj.code, 'x_not_connected');
});

test('validação de entrada: busca vazia e id inválido', async () => {
  const { call } = harness(async () => jsonRes(200, {}));
  assert.equal((await call('/api/x/search/posts')).code, 400);
  assert.equal((await call('/api/x/posts/..%2Fetc')).code, 400);
});
