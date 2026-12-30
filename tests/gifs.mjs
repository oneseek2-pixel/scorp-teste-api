// Harness local do Worker: v43 GET /api/gifs (GifSnap sem chave,
// fetch mockado: nada sai p/ a rede) + DM kind:'gif' preservado
// no sync p/ os dois lados. Rodar: node tests/gifs.mjs
import { ScorpState } from '../worker/src/index.js';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; console.log('FALHA ' + name + (extra ? ' — ' + extra : '')); }
};
const store = new Map();
const ctx = { _init: null,
  blockConcurrencyWhile(fn) { this._init = fn(); },
  storage: {
    async get(key) {
      if (Array.isArray(key))
        return new Map(key.filter(k => store.has(k)).map(k => [k, store.get(k)]));
      return store.get(key);
    },
    async put(key, value) {
      if (key && typeof key === 'object')
        for (const [k, v] of Object.entries(key)) store.set(k, v);
      else store.set(key, value);
    },
    async delete(key) { for (const k of [].concat(key)) store.delete(k); },
  } };
const api = new ScorpState(ctx, {});
await ctx._init;
const j = async (method, p, body, token) => {
  const r = await api.fetch(new Request('http://local' + p, { method,
    headers: { 'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) }));
  let data = null; try { data = await r.json(); } catch {}
  return { status: r.status, data, headers: r.headers };
};

// ---- mock do GifSnap ----
const realFetch = globalThis.fetch;
const upstreamCalls = [];
let upstreamMode = 'ok';
const gifRow = (i) => ({ id: 'g' + i, title: 'Gif ' + i,
  url: 'https://media.gifsnap.com/g' + i + '.gif',
  preview_url: 'https://static.klipy.com/g' + i + '.jpg',
  width: 480, height: 270 });
globalThis.fetch = async (url, opts) => {
  upstreamCalls.push(String(url));
  if (upstreamMode === 'throw') throw new Error('rede caiu');
  if (upstreamMode === 'http500')
    return new Response('erro', { status: 500 });
  if (upstreamMode === 'nodata')
    return Response.json({ resultado: [] });
  if (String(url).includes('/search')) {
    return Response.json({ data: Array.from({ length: 60 }, (_, i) => gifRow(i)) });
  }
  return Response.json({ data: [
    gifRow(1),
    { id: 'g2', title: 'Sem preview', width: 'x', height: 0,
      url: 'https://static.klipy.com/g2.gif' },
    { id: 'bad1', title: 'host fora', url: 'https://evil.example/x.gif' },
    { id: 'bad2', title: 'http', url: 'http://media.gifsnap.com/x.gif' },
    { id: 'bad3', title: 'subdominio', url: 'https://cdn.media.gifsnap.com/x.gif' },
    { id: 'bad4', title: 'sem url' },
    null, 'lixo',
  ] });
};

ok('health version=45', (await j('GET', '/api/health')).data.version === 45);

// trending publico (sem token), normalizado e filtrado
const trend = await j('GET', '/api/gifs');
ok('trending 200 publico', trend.status === 200 && trend.data.ok === true,
  JSON.stringify(trend.data));
ok('upstream trending', upstreamCalls.at(-1) ===
  'https://gifsnap.com/api/v1/gifs/trending', upstreamCalls.at(-1));
ok('so hosts https permitidos (2 de 8)',
  trend.data.items.length === 2, JSON.stringify(trend.data.items));
const first = trend.data.items[0];
ok('item normalizado', first.id === 'g1' && first.title === 'Gif 1' &&
  first.url === 'https://media.gifsnap.com/g1.gif' &&
  first.preview === 'https://static.klipy.com/g1.jpg' &&
  first.width === 480 && first.height === 270 &&
  first.source === 'GifSnap', JSON.stringify(first));
const second = trend.data.items[1];
ok('preview cai p/ url e dimensao invalida vira null',
  second.preview === second.url && second.width === null &&
  second.height === null, JSON.stringify(second));
ok('Cache-Control publico curto',
  /public, max-age=300/.test(trend.headers.get('cache-control') || ''),
  trend.headers.get('cache-control'));

// cache em memoria: repetir nao chama upstream de novo
const callsBefore = upstreamCalls.length;
const trend2 = await j('GET', '/api/gifs');
ok('cache: 2a chamada sem upstream',
  upstreamCalls.length === callsBefore &&
  trend2.data.items.length === 2);

// busca com q codificado + limites
const search = await j('GET', '/api/gifs?q=' + encodeURIComponent('gato feliz') + '&limit=2');
ok('search upstream codificado', upstreamCalls.at(-1) ===
  'https://gifsnap.com/api/v1/gifs/search?q=gato%20feliz', upstreamCalls.at(-1));
ok('limit=2 respeitado', search.data.items.length === 2 &&
  search.data.query === 'gato feliz');
ok('limit acima do teto clampa em 48',
  (await j('GET', '/api/gifs?q=teto&limit=999')).data.items.length === 48);
ok('limit invalido usa padrao 30',
  (await j('GET', '/api/gifs?q=padrao&limit=abc')).data.items.length === 30);
ok('limit=0 usa padrao 30',
  (await j('GET', '/api/gifs?q=zero&limit=0')).data.items.length === 30);
ok('limit=1', (await j('GET', '/api/gifs?q=um&limit=1')).data.items.length === 1);

// falha honesta: 502, items vazio, sem fingir
for (const mode of ['http500', 'throw', 'nodata']) {
  upstreamMode = mode;
  const r = await j('GET', '/api/gifs?q=falha-' + mode);
  ok('upstream ' + mode + ' -> 502 honesto',
    r.status === 502 && r.data.ok === false &&
    Array.isArray(r.data.items) && r.data.items.length === 0 &&
    typeof r.data.error === 'string' && r.data.error.length > 0,
    JSON.stringify(r.data));
}
upstreamMode = 'ok';
globalThis.fetch = realFetch;

// ---- DM kind:'gif' preservado no sync ----
const reg = (u) => j('POST', '/api/auth/register', { name: u, username: u,
  email: u + '@exemplo.com', birthDate: '1990-01-01', password: 'segredo1' });
const a = await reg('ana_gif'), b = await reg('bia_gif');
const tokA = a.data.token, tokB = b.data.token;
const idA = a.data.user.id, idB = b.data.user.id;
const gifMsg = { id: 'm_gif1', senderId: idA, kind: 'gif', text: '',
  imageUrl: 'https://media.gifsnap.com/g1.gif',
  createdAt: new Date().toISOString() };
await j('POST', '/api/sync', { conversations: [{
  id: 'conv_gif', participantIds: [idA, idB], messages: [gifMsg] }] }, tokA);
const stateOf = async (tok) => (await j('GET', '/api/state', undefined, tok)).data;
const msgOf = (st) => (st.conversations || [])
  .find(c => c.id === 'conv_gif')?.messages.find(m => m.id === 'm_gif1');
const seenByB = msgOf(await stateOf(tokB));
ok('DM gif chega p/ o outro lado intacto',
  seenByB?.kind === 'gif' &&
  seenByB?.imageUrl === 'https://media.gifsnap.com/g1.gif',
  JSON.stringify(seenByB));
// outro lado re-sincroniza a mensagem conhecida (read) e o
// remetente re-sincroniza: kind/imageUrl nao somem
await j('POST', '/api/sync', { conversations: [{
  id: 'conv_gif', participantIds: [idA, idB],
  messages: [{ ...gifMsg, read: true }] }] }, tokB);
const afterB = msgOf(await stateOf(tokA));
ok('re-sync do destinatario mantem kind/imageUrl e marca read',
  afterB?.kind === 'gif' &&
  afterB?.imageUrl === 'https://media.gifsnap.com/g1.gif' &&
  afterB?.read === true, JSON.stringify(afterB));
await j('POST', '/api/sync', { conversations: [{
  id: 'conv_gif', participantIds: [idA, idB],
  messages: [{ ...gifMsg, read: true }] }] }, tokA);
const after = msgOf(await stateOf(tokB));
ok('DM gif sobrevive a re-sync dos dois lados',
  after?.kind === 'gif' &&
  after?.imageUrl === 'https://media.gifsnap.com/g1.gif',
  JSON.stringify(after));

console.log(`\ngifs: ${pass}/${pass + fail}`);
if (fail) process.exit(1);
