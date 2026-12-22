// Integração oficial X API v2 (backend-first). Design da Scørp intocado:
// isto é só funcionalidade no servidor. Sem chaves, tudo responde desligado
// com aviso honesto — nada é simulado como se funcionasse.
//
// Variáveis de ambiente (no Render, nunca no chat/código):
//   X_BEARER_TOKEN      app-only, leituras públicas
//   X_CLIENT_ID         OAuth 2.0 PKCE (agir como usuário do X)
//   X_CLIENT_SECRET     só app confidencial (Web App / bot)
//   X_REDIRECT_URI      ex.: https://scorp-teste-api.onrender.com/api/x/oauth/callback
//   X_TOKEN_KEY         32 bytes hex/base64 p/ cifrar tokens guardados (AES-256-GCM)
//   X_API_BASE          opcional, padrão https://api.x.com (testes usam mock)
import crypto from 'node:crypto';

export const X_SCOPES = [
  'tweet.read', 'tweet.write', 'users.read', 'offline.access',
  'follows.read', 'follows.write', 'like.read', 'like.write',
  'mute.read', 'mute.write', 'block.read', 'block.write',
  'bookmark.read', 'bookmark.write', 'list.read', 'list.write',
  'dm.read', 'dm.write', 'space.read', 'media.write',
].join(' ');

const b64url = (buf) => Buffer.from(buf).toString('base64url');
export const pkcePair = () => {
  const verifier = b64url(crypto.randomBytes(48));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
};

function tokenKey(env) {
  const raw = env.X_TOKEN_KEY || '';
  if (!raw) return null;
  const buf = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  return buf.length === 32 ? buf : null;
}
export function encryptToken(env, plain) {
  const key = tokenKey(env);
  if (!key) throw new Error('X_TOKEN_KEY ausente ou inválida (32 bytes hex/base64).');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return ['v1', b64url(iv), b64url(cipher.getAuthTag()), b64url(data)].join('.');
}
export function decryptToken(env, packed) {
  const key = tokenKey(env);
  if (!key) throw new Error('X_TOKEN_KEY ausente ou inválida (32 bytes hex/base64).');
  const [v, iv, tag, data] = String(packed).split('.');
  if (v !== 'v1') throw new Error('Formato de token desconhecido.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
}

export class XApiError extends Error {
  constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra; }
}

export function createXApi({ env = process.env, fetchImpl = fetch, db, save = () => {}, log = console } = {}) {
  const base = (env.X_API_BASE || 'https://api.x.com').replace(/\/$/, '');
  const authorizeBase = env.X_OAUTH_AUTHORIZE_BASE || 'https://x.com/i/oauth2/authorize';
  const cache = new Map(); // GET público, 60s — reduz custo (leitura é paga por recurso)
  const pendingStates = new Map(); // state -> {userId, verifier, expiresAt}

  const configured = () => ({
    appOnly: !!env.X_BEARER_TOKEN,
    oauth: !!(env.X_CLIENT_ID && env.X_REDIRECT_URI),
    tokenEncryption: !!tokenKey(env),
  });
  const anyConfigured = () => configured().appOnly || configured().oauth;

  db.xConnections = db.xConnections || {};

  async function call(path, { method = 'GET', token, json, form, rawBody, contentType, cacheKey } = {}) {
    if (cacheKey) {
      const hit = cache.get(cacheKey);
      if (hit && hit.expiresAt > Date.now()) return hit.value;
    }
    const started = Date.now();
    let res;
    try {
      res = await fetchImpl(base + path, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(json ? { 'Content-Type': 'application/json' } : {}),
          ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
          ...(contentType ? { 'Content-Type': contentType } : {}),
        },
        body: json ? JSON.stringify(json) : form ? new URLSearchParams(form).toString() : rawBody,
      });
    } catch (e) {
      log.error?.(`[x-api] ${method} ${path.split('?')[0]} rede-falhou ${Date.now() - started}ms`);
      throw new XApiError(502, 'Não foi possível falar com a API do X agora.');
    }
    const text = await res.text();
    let data = null; try { data = JSON.parse(text); } catch {}
    log.info?.(`[x-api] ${method} ${path.split('?')[0]} ${res.status} ${Date.now() - started}ms`);
    if (!res.ok) {
      const detail = data?.detail || data?.title || data?.errors?.[0]?.message || `API do X respondeu ${res.status}.`;
      if (res.status === 402) throw new XApiError(402, 'Créditos da API do X esgotados. Recarregue no Developer Console do X.', { code: 'x_credits_depleted' });
      if (res.status === 429) {
        const reset = Number(res.headers.get('x-rate-limit-reset') || 0);
        throw new XApiError(429, 'Limite de requisições da API do X atingido. Tente de novo em instantes.',
          { code: 'x_rate_limited', retryAfterSeconds: reset ? Math.max(1, reset - Math.floor(Date.now() / 1000)) : 60 });
      }
      if (res.status === 401) throw new XApiError(401, 'A API do X recusou a autenticação. Reconecte a conta do X.', { code: 'x_unauthorized' });
      if (res.status === 403) throw new XApiError(403, `A API do X negou o acesso: ${detail}`, { code: 'x_forbidden' });
      throw new XApiError(res.status >= 500 ? 502 : res.status, detail, { code: 'x_api_error' });
    }
    if (cacheKey) cache.set(cacheKey, { value: data, expiresAt: Date.now() + 60_000 });
    return data;
  }

  const appToken = () => {
    if (!env.X_BEARER_TOKEN) throw new XApiError(503, 'API do X não configurada no servidor (falta X_BEARER_TOKEN).', { code: 'x_not_configured' });
    return env.X_BEARER_TOKEN;
  };

  async function tokenRequest(form) {
    const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
    if (env.X_CLIENT_SECRET)
      headers.Authorization = 'Basic ' + Buffer.from(`${env.X_CLIENT_ID}:${env.X_CLIENT_SECRET}`).toString('base64');
    else form.client_id = env.X_CLIENT_ID;
    const res = await fetchImpl(`${base}/2/oauth2/token`, { method: 'POST', headers, body: new URLSearchParams(form).toString() });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.access_token)
      throw new XApiError(502, 'O X não aceitou a troca do código de autorização.', { code: 'x_oauth_failed' });
    return data;
  }

  function storeConnection(userId, tokenData, xUser) {
    const prev = db.xConnections[userId] || {};
    db.xConnections[userId] = {
      xUserId: xUser?.id || prev.xUserId || null,
      username: xUser?.username || prev.username || null,
      name: xUser?.name || prev.name || null,
      scope: tokenData.scope || prev.scope || X_SCOPES,
      accessToken: encryptToken(env, tokenData.access_token),
      refreshToken: tokenData.refresh_token ? encryptToken(env, tokenData.refresh_token) : prev.refreshToken || null,
      expiresAt: Date.now() + (Number(tokenData.expires_in || 7200) * 1000),
      connectedAt: prev.connectedAt || new Date().toISOString(),
    };
    save();
  }

  async function userToken(userId) {
    const conn = db.xConnections[userId];
    if (!conn) throw new XApiError(409, 'Conta do X não conectada. Conecte em /api/x/oauth/start.', { code: 'x_not_connected' });
    if (conn.expiresAt > Date.now() + 60_000) return decryptToken(env, conn.accessToken);
    if (!conn.refreshToken) throw new XApiError(409, 'Sessão do X expirada. Reconecte a conta do X.', { code: 'x_not_connected' });
    const data = await tokenRequest({ grant_type: 'refresh_token', refresh_token: decryptToken(env, conn.refreshToken) });
    storeConnection(userId, data, null);
    return data.access_token;
  }
  const myXId = (userId) => {
    const id = db.xConnections[userId]?.xUserId;
    if (!id) throw new XApiError(409, 'Conta do X não conectada.', { code: 'x_not_connected' });
    return id;
  };

  const clampMax = (v, def = 20, max = 100) => Math.min(max, Math.max(10, Number(v) || def));
  const enc = encodeURIComponent;
  const needQuery = (url) => {
    const q = (url.searchParams.get('q') || '').trim();
    if (!q) throw new XApiError(400, 'Informe o termo de busca (q).');
    if (q.length > 512) throw new XApiError(400, 'Busca longa demais (máx. 512 caracteres).');
    return q;
  };
  const needId = (v, label = 'id') => {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(v || ''))) throw new XApiError(400, `${label} inválido.`);
    return String(v);
  };

  // Retorna true se tratou a rota. ctx: {path, method, url, body, raw, me, send}
  async function handle({ path, method, url, body, raw, me, send }) {
    if (!path.startsWith('/api/x/')) return false;
    try {
      if (path === '/api/x/status' && method === 'GET') {
        const conn = me ? db.xConnections[me.id] : null;
        return send(200, {
          ok: true, configured: configured(), anyConfigured: anyConfigured(),
          connected: !!conn, username: conn?.username || null,
          note: anyConfigured() ? 'Integração pronta. Leituras e escritas são pagas por uso na conta do X Developer.'
            : 'API do X desligada: faltam as chaves nas variáveis de ambiente do servidor.',
        }), true;
      }
      if (path === '/api/x/oauth/start' && method === 'GET') {
        if (!me) return send(401, { error: 'Faça login na Scørp para conectar o X.' }), true;
        if (!configured().oauth) return send(503, { error: 'OAuth do X não configurado (X_CLIENT_ID/X_REDIRECT_URI).', code: 'x_not_configured' }), true;
        if (!configured().tokenEncryption) return send(503, { error: 'Falta X_TOKEN_KEY para guardar o token com segurança.', code: 'x_not_configured' }), true;
        const { verifier, challenge } = pkcePair();
        const state = b64url(crypto.randomBytes(24));
        pendingStates.set(state, { userId: me.id, verifier, expiresAt: Date.now() + 10 * 60_000 });
        const u = new URL(authorizeBase);
        u.search = new URLSearchParams({ response_type: 'code', client_id: env.X_CLIENT_ID,
          redirect_uri: env.X_REDIRECT_URI, scope: X_SCOPES, state,
          code_challenge: challenge, code_challenge_method: 'S256' }).toString();
        return send(200, { authorizeUrl: u.toString() }), true;
      }
      if (path === '/api/x/oauth/callback' && method === 'GET') {
        const state = url.searchParams.get('state') || '';
        const code = url.searchParams.get('code') || '';
        const pending = pendingStates.get(state);
        pendingStates.delete(state);
        if (!pending || pending.expiresAt < Date.now() || !code)
          return send(400, { error: 'Autorização expirada ou inválida. Comece de novo.' }), true;
        const tokenData = await tokenRequest({ grant_type: 'authorization_code', code,
          redirect_uri: env.X_REDIRECT_URI, code_verifier: pending.verifier });
        const meX = await call('/2/users/me', { token: tokenData.access_token });
        storeConnection(pending.userId, tokenData, meX.data);
        return send(200, { ok: true, connected: true, username: meX.data?.username || null }), true;
      }
      if (path === '/api/x/oauth/disconnect' && method === 'POST') {
        if (!me) return send(401, { error: 'Não autenticado.' }), true;
        delete db.xConnections[me.id]; save();
        return send(200, { ok: true, connected: false }), true;
      }

      // Leituras públicas (app-only; caem para token do usuário se só OAuth existir)
      const readToken = async () => env.X_BEARER_TOKEN ? appToken()
        : me ? userToken(me.id) : appToken();
      const publicRead = async (xPath, cacheable = true) => {
        const token = await readToken();
        return send(200, await call(xPath, { token, cacheKey: cacheable && env.X_BEARER_TOKEN ? xPath : null })), true;
      };

      if (path === '/api/x/trends' && method === 'GET') {
        const woeid = needId(url.searchParams.get('woeid') || '1', 'woeid');
        return await publicRead(`/2/trends/by/woeid/${woeid}`);
      }
      if (path === '/api/x/search/posts' && method === 'GET')
        return await publicRead(`/2/tweets/search/recent?query=${enc(needQuery(url))}&max_results=${clampMax(url.searchParams.get('max'))}&tweet.fields=created_at,public_metrics,author_id&expansions=author_id&user.fields=name,username,profile_image_url,verified`);
      if (path === '/api/x/search/users' && method === 'GET')
        return await publicRead(`/2/users/search?query=${enc(needQuery(url))}&max_results=${clampMax(url.searchParams.get('max'))}&user.fields=name,username,profile_image_url,verified,public_metrics`);
      if (path === '/api/x/search/spaces' && method === 'GET')
        return await publicRead(`/2/spaces/search?query=${enc(needQuery(url))}&space.fields=title,state,participant_count,started_at`);
      if (path === '/api/x/search/communities' && method === 'GET')
        return await publicRead(`/2/communities/search?query=${enc(needQuery(url))}&community.fields=name,description,member_count`);
      if (path === '/api/x/search/news' && method === 'GET')
        return await publicRead(`/2/news/search?query=${enc(needQuery(url))}`);
      let m;
      if ((m = /^\/api\/x\/users\/by-username\/([^/]+)$/.exec(path)) && method === 'GET')
        return await publicRead(`/2/users/by/username/${enc(needId(decodeURIComponent(m[1]), 'username'))}?user.fields=name,username,description,profile_image_url,verified,public_metrics,created_at`);
      if ((m = /^\/api\/x\/users\/([^/]+)\/tweets$/.exec(path)) && method === 'GET')
        return await publicRead(`/2/users/${needId(m[1])}/tweets?max_results=${clampMax(url.searchParams.get('max'))}&tweet.fields=created_at,public_metrics`);
      if ((m = /^\/api\/x\/posts\/([^/]+)$/.exec(path)) && method === 'GET')
        return await publicRead(`/2/tweets/${needId(m[1])}?tweet.fields=created_at,public_metrics,author_id&expansions=author_id&user.fields=name,username,profile_image_url,verified`);

      // Daqui pra baixo: agir como usuário do X conectado.
      const needMe = () => { if (!me) throw new XApiError(401, 'Faça login na Scørp.'); return me.id; };

      if (path === '/api/x/me' && method === 'GET')
        return send(200, await call('/2/users/me?user.fields=name,username,profile_image_url,verified,public_metrics',
          { token: await userToken(needMe()) })), true;
      if (path === '/api/x/me/bookmarks' && method === 'GET')
        return send(200, await call(`/2/users/${myXId(needMe())}/bookmarks?max_results=${clampMax(url.searchParams.get('max'))}`,
          { token: await userToken(me.id) })), true;
      if (path === '/api/x/me/liked' && method === 'GET')
        return send(200, await call(`/2/users/${myXId(needMe())}/liked_tweets?max_results=${clampMax(url.searchParams.get('max'))}`,
          { token: await userToken(me.id) })), true;

      if (path === '/api/x/posts' && method === 'POST') {
        const text = String(body.text || '').trim();
        if (!text && !(Array.isArray(body.mediaIds) && body.mediaIds.length))
          return send(400, { error: 'Escreva o texto do post.' }), true;
        const payload = { text };
        if (body.replyToId) payload.reply = { in_reply_to_tweet_id: needId(body.replyToId, 'replyToId') };
        if (body.quotePostId) payload.quote_tweet_id = needId(body.quotePostId, 'quotePostId');
        if (Array.isArray(body.mediaIds) && body.mediaIds.length)
          payload.media = { media_ids: body.mediaIds.slice(0, 4).map((x) => needId(x, 'mediaId')) };
        if (body.poll && Array.isArray(body.poll.options) && body.poll.options.length >= 2)
          payload.poll = { options: body.poll.options.slice(0, 4).map((o) => String(o).slice(0, 25)),
            duration_minutes: Math.min(10080, Math.max(5, Number(body.poll.durationMinutes) || 1440)) };
        if (body.communityId) payload.community_id = needId(body.communityId, 'communityId');
        return send(201, await call('/2/tweets', { method: 'POST', token: await userToken(needMe()), json: payload })), true;
      }
      if ((m = /^\/api\/x\/posts\/([^/]+)$/.exec(path)) && method === 'DELETE')
        return send(200, await call(`/2/tweets/${needId(m[1])}`, { method: 'DELETE', token: await userToken(needMe()) })), true;

      const engage = [
        [/^\/api\/x\/posts\/([^/]+)\/like$/, 'POST', (id, my) => [`/2/users/${my}/likes`, { tweet_id: id }]],
        [/^\/api\/x\/posts\/([^/]+)\/like$/, 'DELETE', (id, my) => [`/2/users/${my}/likes/${id}`, null]],
        [/^\/api\/x\/posts\/([^/]+)\/repost$/, 'POST', (id, my) => [`/2/users/${my}/retweets`, { tweet_id: id }]],
        [/^\/api\/x\/posts\/([^/]+)\/repost$/, 'DELETE', (id, my) => [`/2/users/${my}/retweets/${id}`, null]],
        [/^\/api\/x\/posts\/([^/]+)\/bookmark$/, 'POST', (id, my) => [`/2/users/${my}/bookmarks`, { tweet_id: id }]],
        [/^\/api\/x\/posts\/([^/]+)\/bookmark$/, 'DELETE', (id, my) => [`/2/users/${my}/bookmarks/${id}`, null]],
        [/^\/api\/x\/users\/([^/]+)\/follow$/, 'POST', (id, my) => [`/2/users/${my}/following`, { target_user_id: id }]],
        [/^\/api\/x\/users\/([^/]+)\/follow$/, 'DELETE', (id, my) => [`/2/users/${my}/following/${id}`, null]],
        [/^\/api\/x\/users\/([^/]+)\/mute$/, 'POST', (id, my) => [`/2/users/${my}/muting`, { target_user_id: id }]],
        [/^\/api\/x\/users\/([^/]+)\/mute$/, 'DELETE', (id, my) => [`/2/users/${my}/muting/${id}`, null]],
        [/^\/api\/x\/users\/([^/]+)\/block$/, 'POST', (id, my) => [`/2/users/${my}/blocking`, { target_user_id: id }]],
        [/^\/api\/x\/users\/([^/]+)\/block$/, 'DELETE', (id, my) => [`/2/users/${my}/blocking/${id}`, null]],
      ];
      for (const [re, verb, build] of engage) {
        if (method === verb && (m = re.exec(path))) {
          const [xPath, json] = build(needId(m[1]), myXId(needMe()));
          return send(200, await call(xPath, { method: verb, token: await userToken(me.id), json: json || undefined })), true;
        }
      }

      if (path === '/api/x/dm/events' && method === 'GET')
        return send(200, await call(`/2/dm_events?max_results=${clampMax(url.searchParams.get('max'), 20, 100)}&dm_event.fields=created_at,sender_id,text`,
          { token: await userToken(needMe()) })), true;
      if (path === '/api/x/dm' && method === 'POST') {
        const text = String(body.text || '').trim();
        if (!text) return send(400, { error: 'Escreva a mensagem.' }), true;
        return send(201, await call(`/2/dm_conversations/with/${needId(body.participantId, 'participantId')}/messages`,
          { method: 'POST', token: await userToken(needMe()), json: { text } })), true;
      }
      if ((m = /^\/api\/x\/dm\/([^/]+)\/messages$/.exec(path)) && method === 'POST') {
        const text = String(body.text || '').trim();
        if (!text) return send(400, { error: 'Escreva a mensagem.' }), true;
        return send(201, await call(`/2/dm_conversations/${needId(m[1])}/messages`,
          { method: 'POST', token: await userToken(needMe()), json: { text } })), true;
      }

      if (path === '/api/x/lists' && method === 'POST') {
        const name = String(body.name || '').trim();
        if (!name) return send(400, { error: 'Dê um nome à lista.' }), true;
        return send(201, await call('/2/lists', { method: 'POST', token: await userToken(needMe()),
          json: { name: name.slice(0, 25), description: String(body.description || '').slice(0, 100), private: !!body.private } })), true;
      }
      if ((m = /^\/api\/x\/lists\/([^/]+)\/members$/.exec(path)) && (method === 'POST' || method === 'DELETE')) {
        const userId = needId(body.userId, 'userId');
        const xPath = method === 'POST' ? `/2/lists/${needId(m[1])}/members` : `/2/lists/${needId(m[1])}/members/${userId}`;
        return send(200, await call(xPath, { method, token: await userToken(needMe()),
          json: method === 'POST' ? { user_id: userId } : undefined })), true;
      }

      if (path === '/api/x/media' && method === 'POST') {
        // Upload simples (imagem/GIF pequeno). Vídeo grande usa o fluxo
        // initialize/append/finalize da API oficial — ver docs/X-API.md.
        if (!raw?.length) return send(400, { error: 'Envie o arquivo no corpo da requisição.' }), true;
        if (raw.length > 15 * 1024 * 1024) return send(413, { error: 'Arquivo maior que 15 MB neste caminho. Use upload em partes.' }), true;
        const token = await userToken(needMe());
        const form = new FormData();
        form.append('media', new Blob([raw], { type: body.contentType || 'application/octet-stream' }), 'media');
        form.append('media_category', String(body.category || 'tweet_image'));
        let res;
        try {
          res = await fetchImpl(`${base}/2/media/upload`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
        } catch { throw new XApiError(502, 'Não foi possível falar com a API do X agora.'); }
        const data = await res.json().catch(() => null);
        if (!res.ok) throw new XApiError(res.status >= 500 ? 502 : res.status, data?.detail || 'Upload recusado pela API do X.');
        return send(201, data), true;
      }

      return send(404, { error: 'Rota X não existe na Scørp.', path }), true;
    } catch (e) {
      if (e instanceof XApiError) return send(e.status, { error: e.message, ...e.extra }), true;
      log.error?.('[x-api] erro interno', String(e?.message || e));
      return send(500, { error: 'Erro interno na integração com o X.' }), true;
    }
  }

  return { handle, configured, _pendingStates: pendingStates };
}
