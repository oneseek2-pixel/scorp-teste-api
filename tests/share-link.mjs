// v57: GET /api/share/post/<id> p/ link limpo /p/<id> virar
// preview de video fora da Scorp. Publico so p/ post que
// deslogado ja ve; categoria sem nome/@; privado/apagado/
// prova 404. Rodar: node tests/share-link.mjs
import { ScorpState } from '../worker/src/index.js';
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; console.log('FALHA ' + name + (extra ? ' — ' + extra : '')); }
};
const store = new Map([['db', {
  accounts: [
    { id: 'u_real', username: 'real', name: 'Real', email: '', bio: '', avatar: '', banner: '' },
    { id: 'u_br', username: 'scorpbrasil', name: 'Scorp Brasil', email: '', bio: '', avatar: '', banner: '', officialScorp: true, affiliatedTo: 's' },
    { id: 'u_prova', username: 'prova_cat1', name: 'Prova', email: '', bio: '', avatar: '', banner: '' },
  ],
  sessions: {}, uploads: {},
  state: { posts: [
    { id: 'p_video', authorId: 'u_real', content: 'olha esse vídeo <b>',
      media: [{ type: 'video', url: '/api/uploads/abc', width: 720, height: 1280 }] },
    { id: 'p_cat', authorId: 'u_br', content: 'notícia do Brasil',
      media: [{ type: 'video', url: 'https://scorp-teste-api.oneseek2.workers.dev/api/uploads/def' }] },
    { id: 'p_priv', authorId: 'u_real', content: 'segredo',
      visibility: 'close_friends',
      media: [{ type: 'video', url: '/api/uploads/ghi' }] },
    { id: 'p_del', authorId: 'u_real', content: 'apagado', media: [] },
    { id: 'p_prova', authorId: 'u_prova', content: 'prova', media: [] },
  ], deletedPostIds: ['p_del'], followEdges: {}, users: [] },
  updatedAt: new Date().toISOString(),
}]]);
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
const api = new ScorpState(ctx, {});
await ctx._init;
const j = async (p) => {
  const r = await api.fetch(new Request('https://api.local' + p));
  let data = null; try { data = await r.json(); } catch {}
  return { status: r.status, data };
};
ok('health version=59', (await j('/api/health')).data.version === 59);
const v = await j('/api/share/post/p_video');
ok('video publico 200 + url absoluta + autor',
  v.status === 200 && v.data.post.media[0].type === 'video' &&
  v.data.post.media[0].url === 'https://api.local/api/uploads/abc' &&
  v.data.post.media[0].width === 720 &&
  v.data.post.author.username === 'real', JSON.stringify(v.data));
const c = await j('/api/share/post/p_cat');
ok('categoria sem nome/@/foto',
  c.status === 200 && c.data.post.categoryFeed === true &&
  c.data.post.author === null, JSON.stringify(c.data));
for (const id of ['p_priv', 'p_del', 'p_prova', 'p_nada']) {
  const r = await j('/api/share/post/' + id);
  ok(id + ' nao vaza (404)', r.status === 404, String(r.status));
}
console.log(`\nshare-link: ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
