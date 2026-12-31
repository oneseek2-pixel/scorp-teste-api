// Harness local: v60 restaura @italo (QA 30/12 23:33).
// Banco igual ao real: dono Premium 3650d trocou o @ p/ outro
// handle, @italo livre, seguidor/post no mesmo id. Na subida:
// volta @italo no mesmo id, Premium/seguidor intactos, historico
// guarda o handle trocado, by-handle antigo resolve, terceiro
// nao pega @italo reservado e troca futura do dono nao e desfeita
// numa segunda subida (flag one-time). Rodar: node tests/italo-restore.mjs
import { ScorpState } from '../worker/src/index.js';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; console.log('FALHA ' + name + (extra ? ' — ' + extra : '')); }
};
const acc = (id, username, extra = {}) => ({ id, username,
  name: username, email: '', bio: '', avatar: '', banner: '', ...extra });
const store = new Map([
  ['db', {
    accounts: [
      acc('u_dono', 'd3focer', { name: '🇧🇷', premiumTier: 'premium',
        premiumDurationDays: 3650,
        premiumActivatedAt: '2026-12-29T22:22:30.543Z',
        premiumExpiresAt: '2036-12-27T20:59:18.241Z' }),
      acc('u_empresas', 'empresas', { name: 'Scorp Empresas' }),
      acc('u_comum', 'comum_it'),
    ],
    sessions: {}, uploads: {},
    state: { posts: [{ id: 'p_dono', authorId: 'u_dono',
        text: 'post do dono', createdAt: '2026-12-30T00:00:00.000Z' }],
      followEdges: { u_comum: ['u_dono'] },
      users: [{ id: 'u_dono', username: 'd3focer', verified: 'blue' }] },
    updatedAt: new Date().toISOString(),
  }],
  ['rooms', { rooms: [] }],
]);
const makeCtx = () => ({ _init: null,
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
  } });
const req = (path, method = 'GET', body, token) => new Request(
  'https://api.test' + path, { method,
    headers: { 'content-type': 'application/json',
      ...(token ? { authorization: 'Bearer ' + token } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}) });

const st = new ScorpState(makeCtx(), {});
await st.ctx._init;
const db = store.get('db');
const dono = db.accounts.find(a => a.id === 'u_dono');
ok('@italo restaurado no mesmo id', dono.username === 'italo', dono.username);
ok('Premium 3650d intacto', dono.premiumTier === 'premium' &&
  dono.premiumDurationDays === 3650 &&
  Date.parse(dono.premiumExpiresAt) > Date.parse('2036-01-01'));
ok('historico guarda handle trocado',
  (dono.usernameHistory || []).some(x => x.username === 'd3focer'));
ok('seguidor intacto', (db.state.followEdges.u_comum || []).includes('u_dono'));

let r = await st.fetch(req('/api/users/by-handle/italo'));
let j = await r.json();
ok('by-handle/italo deslogado 200 Premium azul', r.status === 200 &&
  j.user.username === 'italo' && j.user.verified === 'blue' &&
  j.user.premiumTier === 'premium' && j.user.followersCount >= 1,
  JSON.stringify(j).slice(0, 200));
r = await st.fetch(req('/api/users/by-handle/d3focer'));
j = await r.json();
ok('handle antigo resolve alias', r.status === 200 &&
  j.user.username === 'italo' && j.aliasOf === 'italo');
r = await st.fetch(req('/api/state'));
j = await r.json();
ok('state deslogado tem @italo', (j.users || [])
  .some(u => u.username === 'italo' && u.id === 'u_dono'));

// Terceiro nao pega @ reservado; dono troca e retoma @italo.
const tokenComum = await st.newSession('u_comum');
r = await st.fetch(req('/api/auth/username', 'PATCH',
  { username: 'italo' }, tokenComum));
ok('terceiro nao pega @italo reservado', r.status === 409, String(r.status));
const tokenDono = await st.newSession('u_dono');
r = await st.fetch(req('/api/auth/username', 'PATCH',
  { username: 'outrohandle' }, tokenDono));
ok('dono troca @ de novo', r.status === 200, String(r.status));
// Segunda subida nao desfaz a troca futura (flag one-time).
const st2 = new ScorpState(makeCtx(), {});
await st2.ctx._init;
ok('segunda subida nao desfaz troca do dono',
  store.get('db').accounts.find(a => a.id === 'u_dono').username ===
    'outrohandle');
r = await st2.fetch(req('/api/auth/username', 'PATCH',
  { username: 'italo' }, tokenDono));
ok('dono retoma @italo reservado', r.status === 200, String(r.status));
r = await st2.fetch(req('/api/users/by-handle/outrohandle'));
j = await r.json();
ok('historico da troca nova resolve', r.status === 200 &&
  j.user.username === 'italo');

console.log(`\nitalo-restore: ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
