// Harness local do Worker: anuncios v36 (placement search, abaixo
// da barra Explorar/Assuntos e acima dos assuntos), sem rede.
// Prova: house ad p/ anonimo, 402 sem credito, desconto de 1 por
// anuncio, @italoy infinito sem descontar, placement invalido,
// data: gigante recusado, delete alheio negado e nada no feed.
// Rodar: node tests/ads.mjs   (exit != 0 se algo falhar)
import { ScorpState } from '../worker/src/index.js';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; console.log('FALHA ' + name + (extra ? ' — ' + extra : '')); }
};

// Banco "antigo" (pre-v36): sem db.ads nem db.adCredits.
const store = new Map([['db', {
  accounts: [], sessions: {}, uploads: {},
  state: { posts: [], users: [] },
  updatedAt: new Date().toISOString(),
}]]);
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
const reg = (username, email) => j('POST', '/api/auth/register',
  { name: username, username, email, password: 'segredo1',
    birthDate: '1990-05-01' });
const adBody = (extra = {}) => ({
  title: 'Loja da Ana', text: 'Oferta da semana, aproveita.',
  advertiser: 'Loja da Ana', url: 'https://example.com/oferta',
  imageUrl: 'https://example.com/banner.jpg', placement: 'search',
  ...extra,
});

// ---- anonimo: house ad + credit null (banco antigo inicializado) ----
ok('banco antigo ganhou db.ads/db.adCredits',
  Array.isArray(api.db.ads) && api.db.adCredits &&
  typeof api.db.adCredits === 'object');
const anon = await j('GET', '/api/ads?placement=search');
ok('anon GET -> 200 house Clash Royale + credit null + mine []',
  anon.status === 200 && anon.data.ok === true &&
  anon.data.credit === null &&
  Array.isArray(anon.data.mine) && anon.data.mine.length === 0 &&
  anon.data.ads.length === 1 &&
  anon.data.ads[0].id === 'ad_house_clash' &&
  anon.data.ads[0].title === 'Clash Royale' &&
  anon.data.ads[0].advertiser === 'Supercell' &&
  anon.data.ads[0].text === 'Monte seu deck e entre na arena.' &&
  anon.data.ads[0].url === 'https://supercell.com/en/games/clashroyale/' &&
  anon.data.ads[0].imageUrl ===
    'https://scorp-teste.pages.dev/assets/ads-clash-royale.jpg' &&
  anon.data.ads[0].placement === 'search' &&
  anon.data.ads[0].cta === 'Saiba mais' &&
  anon.data.ads[0].label === 'Anúncio' &&
  anon.data.ads[0].authorUsername === null,
  JSON.stringify(anon.data));
ok('GET placement invalido -> 400',
  (await j('GET', '/api/ads?placement=feed')).status === 400);
ok('POST anonimo -> 401',
  (await j('POST', '/api/ads', adBody())).status === 401);

const regItaloy = await reg('Italoy', 'italoy@ads.dev');
const regAna = await reg('ana_ads', 'ana@ads.dev');
const regBeto = await reg('beto_ads', 'beto@ads.dev');
ok('cadastros italoy/ana/beto',
  [regItaloy, regAna, regBeto].every(r => r.status === 200),
  JSON.stringify([regItaloy.status, regAna.status, regBeto.status]));
const tokItaloy = regItaloy.data.token, idItaloy = regItaloy.data.user.id;
const tokAna = regAna.data.token, idAna = regAna.data.user.id;
const tokBeto = regBeto.data.token;

// ---- comum sem credito: 402, nada gravado, nada no feed ----
const semCredito = await j('POST', '/api/ads', adBody(), tokAna);
ok('comum sem credito -> 402 com credit zerado',
  semCredito.status === 402 && !!semCredito.data.error &&
  semCredito.data.credit.infinite === false &&
  semCredito.data.credit.balance === 0 &&
  semCredito.data.credit.canPost === false &&
  semCredito.data.credit.username === 'ana_ads',
  JSON.stringify(semCredito.data));
ok('402 nao gravou anuncio nem post',
  api.db.ads.length === 0 && api.db.state.posts.length === 0);
const getAna0 = await j('GET', '/api/ads?placement=search', undefined, tokAna);
ok('GET logada sem credito: house + credit proprio + mine []',
  getAna0.data.ads[0].id === 'ad_house_clash' &&
  getAna0.data.credit.balance === 0 &&
  getAna0.data.credit.canPost === false &&
  getAna0.data.mine.length === 0);

// ---- com credito: posta, desconta 1, fora do feed ----
api.db.adCredits[idAna] = 2; // concessao manual (sem endpoint publico)
const post1 = await j('POST', '/api/ads',
  adBody({ imageUrl: undefined, mediaUrl: '/api/uploads/abcdef0123456789abcd' }),
  tokAna);
ok('com credito posta (mediaUrl upload) -> 201, saldo 2->1',
  post1.status === 201 && post1.data.ok === true &&
  post1.data.ad.title === 'Loja da Ana' &&
  post1.data.ad.imageUrl === '/api/uploads/abcdef0123456789abcd' &&
  post1.data.ad.placement === 'search' &&
  post1.data.ad.cta === 'Saiba mais' &&
  post1.data.ad.label === 'Anúncio' &&
  post1.data.ad.authorUsername === 'ana_ads' &&
  !!post1.data.ad.createdAt &&
  post1.data.credit.balance === 1 && post1.data.credit.canPost === true,
  JSON.stringify(post1.data));
ok('anuncio NAO virou post no feed/state',
  api.db.state.posts.length === 0 && api.db.ads.length === 1);
const anonDepois = await j('GET', '/api/ads?placement=search');
ok('anon ve o anuncio real (sem house) e credit segue null',
  anonDepois.data.ads.length === 1 &&
  anonDepois.data.ads[0].id === post1.data.ad.id &&
  anonDepois.data.credit === null && anonDepois.data.mine.length === 0);
const getAna1 = await j('GET', '/api/ads?placement=search', undefined, tokAna);
ok('mine da Ana traz o anuncio dela; sem vazar adCredits',
  getAna1.data.mine.length === 1 &&
  getAna1.data.mine[0].id === post1.data.ad.id &&
  !JSON.stringify(getAna1.data).includes('adCredits'));
const post2 = await j('POST', '/api/ads',
  adBody({ title: 'Segundo da Ana', advertiser: undefined }), tokAna);
ok('segundo anuncio desconta 1->0 e anunciante cai no nome',
  post2.status === 201 && post2.data.credit.balance === 0 &&
  post2.data.credit.canPost === false &&
  post2.data.ad.advertiser === 'ana_ads' &&
  api.db.adCredits[idAna] === undefined,
  JSON.stringify(post2.data));
ok('terceiro sem credito -> 402 de novo',
  (await j('POST', '/api/ads', adBody(), tokAna)).status === 402);

// ---- validacao (antes do credito: invalido nunca desconta) ----
ok('placement invalido -> 400',
  (await j('POST', '/api/ads', adBody({ placement: 'feed' }), tokItaloy))
    .status === 400);
ok('titulo >80 -> 400',
  (await j('POST', '/api/ads', adBody({ title: 'x'.repeat(81) }), tokItaloy))
    .status === 400);
ok('texto >280 -> 400',
  (await j('POST', '/api/ads', adBody({ text: 'x'.repeat(281) }), tokItaloy))
    .status === 400);
ok('anunciante >60 -> 400',
  (await j('POST', '/api/ads',
    adBody({ advertiser: 'x'.repeat(61) }), tokItaloy)).status === 400);
ok('url http (sem https) -> 400',
  (await j('POST', '/api/ads',
    adBody({ url: 'http://example.com' }), tokItaloy)).status === 400);
const dataGigante = await j('POST', '/api/ads',
  adBody({ imageUrl: 'data:image/png;base64,' + 'A'.repeat(100_000) }),
  tokItaloy);
ok('imageUrl data: gigante -> 400 com erro claro',
  dataGigante.status === 400 && /data:/.test(dataGigante.data.error) &&
  /upload/i.test(dataGigante.data.error),
  JSON.stringify(dataGigante.data).slice(0, 200));
ok('validacao nao gravou anuncio', api.db.ads.length === 2);

// ---- @italoy infinito: posta 2x sem descontar ----
api.db.adCredits[idItaloy] = 7; // mesmo com saldo, infinito nao mexe
const getItaloy0 = await j('GET', '/api/ads?placement=search',
  undefined, tokItaloy);
ok('GET @italoy: credit infinito, balance null, canPost true',
  getItaloy0.data.credit.infinite === true &&
  getItaloy0.data.credit.balance === null &&
  getItaloy0.data.credit.canPost === true &&
  getItaloy0.data.credit.username === 'Italoy',
  JSON.stringify(getItaloy0.data.credit));
const dono1 = await j('POST', '/api/ads',
  adBody({ title: 'Anuncio do dono 1', advertiser: 'Scorp' }), tokItaloy);
const dono2 = await j('POST', '/api/ads',
  adBody({ title: 'Anuncio do dono 2', advertiser: 'Scorp' }), tokItaloy);
ok('@italoy posta 2x -> 201/201, credito infinito intacto',
  dono1.status === 201 && dono2.status === 201 &&
  dono1.data.credit.infinite === true &&
  dono2.data.credit.balance === null &&
  api.db.adCredits[idItaloy] === 7,
  JSON.stringify([dono1.data, dono2.data]));
const getTodos = await j('GET', '/api/ads?placement=search',
  undefined, tokItaloy);
ok('mais novo primeiro; mine do dono so os dele',
  getTodos.data.ads[0].id === dono2.data.ad.id &&
  getTodos.data.ads.length === 4 &&
  getTodos.data.mine.length === 2 &&
  getTodos.data.mine.every(ad => ad.authorUsername === 'Italoy'));
const getBeto = await j('GET', '/api/ads?placement=search', undefined, tokBeto);
ok('terceiro nao ve credito alheio (so o proprio, zerado)',
  getBeto.data.credit.balance === 0 &&
  getBeto.data.mine.length === 0 &&
  !JSON.stringify(getBeto.data).includes('adCredits'));
const stateAna = await j('GET', '/api/state', undefined, tokAna);
ok('/api/state sem anuncio nem adCredits',
  !JSON.stringify(stateAna.data).includes('adCredits') &&
  !JSON.stringify(stateAna.data).includes(dono1.data.ad.id));

// ---- delete: alheio negado, house nao, dono/@italoy sim ----
ok('delete anonimo -> 401',
  (await j('DELETE', '/api/ads/' + post1.data.ad.id)).status === 401);
ok('delete alheio -> 403 e anuncio fica',
  (await j('DELETE', '/api/ads/' + post1.data.ad.id, undefined, tokBeto))
    .status === 403 &&
  api.db.ads.some(ad => ad.id === post1.data.ad.id));
ok('delete house -> 400',
  (await j('DELETE', '/api/ads/ad_house_clash', undefined, tokItaloy))
    .status === 400);
ok('delete inexistente -> 404',
  (await j('DELETE', '/api/ads/ad_nada', undefined, tokItaloy)).status === 404);
ok('dona apaga o proprio -> 200',
  (await j('DELETE', '/api/ads/' + post1.data.ad.id, undefined, tokAna))
    .status === 200 &&
  !api.db.ads.some(ad => ad.id === post1.data.ad.id));
ok('@italoy apaga anuncio alheio -> 200',
  (await j('DELETE', '/api/ads/' + post2.data.ad.id, undefined, tokItaloy))
    .status === 200);
await j('DELETE', '/api/ads/' + dono1.data.ad.id, undefined, tokItaloy);
await j('DELETE', '/api/ads/' + dono2.data.ad.id, undefined, tokItaloy);
const anonFinal = await j('GET', '/api/ads?placement=search');
ok('sem anuncio ativo, house volta',
  anonFinal.data.ads.length === 1 &&
  anonFinal.data.ads[0].id === 'ad_house_clash');

// ---- teto de 100, mais novo primeiro ----
api.db.ads = Array.from({ length: 100 }, (_, i) => ({
  id: 'ad_seed_' + i, title: 'Seed ' + i, text: 'seed',
  advertiser: 'Seed', url: 'https://example.com',
  imageUrl: 'https://example.com/b.jpg', placement: 'search',
  authorId: 'u_seed', authorUsername: 'seed',
  createdAt: new Date(Date.now() - (i + 1) * 1000).toISOString(),
}));
const postCap = await j('POST', '/api/ads',
  adBody({ title: 'Estoura o teto' }), tokItaloy);
ok('cap 100: novo entra na frente, mais antigo sai',
  postCap.status === 201 && api.db.ads.length === 100 &&
  api.db.ads[0].id === postCap.data.ad.id &&
  !api.db.ads.some(ad => ad.id === 'ad_seed_99'));

console.log(`\n${pass} passaram, ${fail} falharam`);
process.exit(fail ? 1 : 0);
